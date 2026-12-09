import { gunzipSync } from 'node:zlib';

import { probePort } from './proc';

const SEND_HIGH_WATER = 1024 * 1024;
const QUEUE_LIMIT = 1024 * 1024;

const HOP_BY_HOP = [
    'connection',
    'keep-alive',
    'transfer-encoding',
    'upgrade',
    'proxy-connection',
    'te',
    'trailer',
];

export interface PreviewClient {
    send(data: string | Buffer): number;
    close(code?: number, reason?: string): void;
    getBufferedAmount(): number;
}

export interface PreviewSocketData {
    role: 'preview';
    ok: true;
    upstreamUrl: string;
    headers: Record<string, string>;
    protocols: string[] | undefined;
    bridge: PreviewBridge | null;
    closed: boolean;
}

/**
 * HTTP and WebSocket proxy to `next dev`. While the port is closed the body is
 * the plain text `dev server is not ready` and the status is 502. There is no
 * interstitial page.
 */
export async function proxyPreview(
    req: Request,
    url: URL,
    devPort: number,
    upgrade: (data: PreviewSocketData) => boolean,
): Promise<Response | undefined> {
    if (isWebSocketUpgrade(req)) {
        if (!(await probePort(devPort))) return notReady();
        const protocol = req.headers.get('sec-websocket-protocol');
        const protocols =
            protocol === null
                ? undefined
                : protocol
                      .split(',')
                      .map((item) => item.trim())
                      .filter((item) => item !== '');
        const data: PreviewSocketData = {
            role: 'preview',
            ok: true,
            upstreamUrl: devTarget('ws', devPort, url.pathname, url.search),
            headers: upstreamHeaders(req),
            protocols: protocols !== undefined && protocols.length > 0 ? protocols : undefined,
            bridge: null,
            closed: false,
        };
        if (!upgrade(data)) return text('Upgrade Required', 426);
        return undefined;
    }
    return proxyHttp(req, url, devPort);
}

export class PreviewBridge {
    private upstream: WebSocket | null = null;
    private stopped = false;
    private readonly toClient: Array<string | Buffer> = [];
    private toClientBytes = 0;
    private readonly toUpstream: Array<string | Buffer> = [];
    private toUpstreamBytes = 0;
    private blocked = false;

    constructor(
        private readonly client: PreviewClient,
        private readonly info: PreviewSocketData,
    ) {}

    start(): void {
        let upstream: WebSocket;
        try {
            upstream = openWebSocket(this.info.upstreamUrl, {
                headers: this.info.headers,
                protocols: this.info.protocols,
            });
        } catch (error) {
            console.error('hive-sandbox-agent: preview websocket failed', error);
            this.fail();
            return;
        }
        this.upstream = upstream;
        upstream.addEventListener('open', () => {
            this.flushUpstream();
        });
        upstream.addEventListener('message', (event) => {
            this.enqueueClient(asPayload(event.data));
        });
        upstream.addEventListener('close', () => {
            this.fail();
        });
        upstream.addEventListener('error', () => {
            this.fail();
        });
    }

    fromClient(data: string | Buffer): void {
        if (this.stopped) return;
        if (
            !this.enqueue(
                this.toUpstream,
                data,
                (bytes) => {
                    this.toUpstreamBytes = bytes;
                },
                this.toUpstreamBytes,
            )
        ) {
            this.fail();
            return;
        }
        this.flushUpstream();
    }

    onDrain(): void {
        this.blocked = false;
        this.flushClient();
    }

    stop(): void {
        if (this.stopped) return;
        this.stopped = true;
        this.upstream?.close();
    }

    private enqueueClient(data: string | Buffer): void {
        if (this.stopped) return;
        if (
            !this.enqueue(
                this.toClient,
                data,
                (bytes) => {
                    this.toClientBytes = bytes;
                },
                this.toClientBytes,
            )
        ) {
            this.fail();
            return;
        }
        this.flushClient();
    }

    private flushClient(): void {
        if (this.stopped || this.blocked) return;
        while (this.toClient.length > 0) {
            const next = this.toClient[0];
            if (next === undefined) break;
            const status = this.client.send(next);
            if (status === 0) {
                this.fail();
                return;
            }
            this.toClient.shift();
            this.toClientBytes -= byteLength(next);
            if (status < 0 || this.client.getBufferedAmount() > SEND_HIGH_WATER) {
                this.blocked = true;
                return;
            }
        }
    }

    private flushUpstream(): void {
        const upstream = this.upstream;
        if (upstream === null || upstream.readyState !== WebSocket.OPEN) return;
        while (this.toUpstream.length > 0) {
            const next = this.toUpstream[0];
            if (next === undefined) break;
            upstream.send(next);
            this.toUpstream.shift();
            this.toUpstreamBytes -= byteLength(next);
        }
    }

    private enqueue(
        queue: Array<string | Buffer>,
        data: string | Buffer,
        setBytes: (bytes: number) => void,
        current: number,
    ): boolean {
        const size = byteLength(data);
        if (current + size > QUEUE_LIMIT) return false;
        queue.push(data);
        setBytes(current + size);
        return true;
    }

    private fail(): void {
        if (this.stopped) return;
        this.stopped = true;
        this.upstream?.close();
        try {
            this.client.close(1011, 'dev server is not ready');
        } catch {
            /* The browser already hung up. */
        }
    }
}

async function proxyHttp(req: Request, url: URL, devPort: number): Promise<Response> {
    // String concatenation keeps `//host` and `/\host` as a path. `new URL`
    // would treat them as a protocol-relative target and leave this process.
    const target = devTarget('http', devPort, url.pathname, url.search);
    const headers = new Headers(req.headers);
    for (const name of HOP_BY_HOP) headers.delete(name);
    headers.delete('authorization');
    headers.delete('x-forwarded-for');
    // Ask for identity, and never forward a gzip header: Bun fetch inflates
    // the body and would otherwise leave Content-Encoding: gzip for the browser.
    headers.set('accept-encoding', 'identity');
    const host = req.headers.get('host');
    if (host !== null) {
        headers.set('host', host);
        headers.set('x-forwarded-host', host);
    }
    headers.set('x-forwarded-proto', 'http');
    const method = req.method;
    const hasBody = method !== 'GET' && method !== 'HEAD';
    try {
        const init: RequestInit & { duplex: 'half' } = {
            method,
            headers,
            body: hasBody ? req.body : undefined,
            redirect: 'manual',
            duplex: 'half',
        };
        const upstream = await fetch(target, init);
        return decodedResponse(upstream);
    } catch {
        return notReady();
    }
}

function devTarget(
    protocol: 'http' | 'ws',
    devPort: number,
    pathname: string,
    search: string,
): string {
    const path = pathname.startsWith('/') ? pathname : `/${pathname}`;
    return `${protocol}://127.0.0.1:${String(devPort)}${path}${search}`;
}

async function decodedResponse(upstream: Response): Promise<Response> {
    const raw = Buffer.from(await upstream.arrayBuffer());
    const encoding = upstream.headers.get('content-encoding');
    const gzipMagic = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
    let body: Buffer = raw;
    if (encoding?.toLowerCase().includes('gzip') === true || gzipMagic) {
        try {
            body = Buffer.from(gunzipSync(raw));
        } catch {
            body = raw;
        }
    }
    const headers = new Headers(upstream.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');
    headers.delete('transfer-encoding');
    return new Response(Uint8Array.from(body), { status: upstream.status, headers });
}

function upstreamHeaders(req: Request): Record<string, string> {
    const headers: Record<string, string> = {};
    const host = req.headers.get('host');
    if (host !== null) headers.Host = host;
    // The site's cookies stay. The editor's bearer token and client address do not.
    const origin = req.headers.get('origin');
    if (origin !== null) headers.Origin = origin;
    const cookie = req.headers.get('cookie');
    if (cookie !== null) headers.Cookie = cookie;
    return headers;
}

/** DOM's constructor types only list subprotocols. Bun also accepts headers. */
function openWebSocket(url: string, options: Bun.WebSocketOptions): WebSocket {
    const Socket = WebSocket as unknown as new (
        target: string,
        socketOptions?: Bun.WebSocketOptions,
    ) => WebSocket;
    return new Socket(url, options);
}

function isWebSocketUpgrade(req: Request): boolean {
    const upgrade = req.headers.get('upgrade');
    return upgrade !== null && upgrade.toLowerCase() === 'websocket';
}

function asPayload(data: unknown): string | Buffer {
    if (typeof data === 'string') return data;
    if (Buffer.isBuffer(data)) return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (ArrayBuffer.isView(data)) {
        return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    }
    return String(data);
}

function byteLength(data: string | Buffer): number {
    return typeof data === 'string' ? Buffer.byteLength(data) : data.length;
}

function notReady(): Response {
    return text('dev server is not ready', 502);
}

function text(body: string, status: number): Response {
    return new Response(body, {
        status,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
}
