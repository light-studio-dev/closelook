import { request as httpRequest } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import type { IncomingMessage } from 'node:http';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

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

function proxyHttp(req: Request, url: URL, devPort: number): Promise<Response> {
    // The path is sent as the request-target. `new URL` would turn `//host`
    // and `/\host` into a protocol-relative request and leave this process.
    const path = devPath(url.pathname, url.search);
    let headers: Headers;
    try {
        headers = copiedRequestHeaders(req);
    } catch {
        return Promise.resolve(text('Bad Request', 400));
    }
    return new Promise((resolve) => {
        const upstream = httpRequest(
            {
                hostname: '127.0.0.1',
                port: devPort,
                method: req.method,
                path,
                headers: headerRecord(headers),
            },
            (incoming) => {
                settleUpstream(req.method, incoming, resolve);
            },
        );
        upstream.on('error', () => {
            resolve(notReady());
        });
        if (req.method !== 'GET' && req.method !== 'HEAD' && req.body !== null) {
            Readable.fromWeb(req.body as unknown as NodeReadableStream).pipe(upstream);
            return;
        }
        upstream.end();
    });
}

function copiedRequestHeaders(req: Request): Headers {
    const headers = new Headers(req.headers);
    for (const name of HOP_BY_HOP) headers.delete(name);
    headers.delete('authorization');
    headers.delete('proxy-authorization');
    headers.delete('x-forwarded-for');
    // Identity so `next dev` does not gzip. A response that is gzip anyway is
    // inflated below, and the gzip header is not forwarded.
    headers.set('accept-encoding', 'identity');
    const host = req.headers.get('host');
    if (host !== null) {
        headers.set('host', host);
        headers.set('x-forwarded-host', host);
    }
    headers.set('x-forwarded-proto', 'http');
    return headers;
}

function settleUpstream(
    method: string,
    incoming: IncomingMessage,
    resolve: (response: Response) => void,
): void {
    const status = incoming.statusCode ?? 502;
    const encoding = headerText(incoming.headers['content-encoding']);
    const gzip = encoding.toLowerCase().includes('gzip');
    const headers = responseHeaders(incoming, method === 'HEAD');
    if (method === 'HEAD') {
        incoming.resume();
        resolve(new Response(null, { status, headers }));
        return;
    }
    if (!gzip) {
        resolve(
            new Response(Readable.toWeb(incoming) as unknown as ReadableStream, {
                status,
                headers,
            }),
        );
        return;
    }
    void gunzipResponse(incoming, status, headers).then(resolve);
}

/**
 * Inflate only when the upstream says `Content-Encoding: gzip`. The first
 * byte opens the response; the rest is not buffered. A body that is not gzip
 * becomes 502 `upstream gzip decode failed`, never `dev server is not ready`.
 */
function gunzipResponse(
    incoming: IncomingMessage,
    status: number,
    headers: Headers,
): Promise<Response> {
    const gunzip = createGunzip();
    incoming.pipe(gunzip);
    return new Promise((resolve) => {
        const fail = (): void => {
            gunzip.removeAllListeners();
            incoming.destroy();
            resolve(text('upstream gzip decode failed', 502));
        };
        gunzip.once('error', fail);
        gunzip.once('end', () => {
            gunzip.removeAllListeners();
            resolve(new Response(null, { status, headers }));
        });
        gunzip.once('data', (chunk: Buffer) => {
            gunzip.removeAllListeners('error');
            gunzip.removeAllListeners('end');
            const rest = new PassThrough();
            rest.write(chunk);
            gunzip.pipe(rest);
            gunzip.once('error', () => {
                rest.destroy();
            });
            resolve(
                new Response(Readable.toWeb(rest) as unknown as ReadableStream, {
                    status,
                    headers,
                }),
            );
        });
    });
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

function responseHeaders(incoming: IncomingMessage, keepLength: boolean): Headers {
    const headers = new Headers();
    for (const [key, value] of Object.entries(incoming.headers)) {
        if (value === undefined) continue;
        const name = key.toLowerCase();
        if (
            HOP_BY_HOP.includes(name) ||
            name === 'content-encoding' ||
            name === 'transfer-encoding'
        ) {
            continue;
        }
        if (name === 'content-length' && !keepLength) continue;
        const items = Array.isArray(value) ? value : [value];
        for (const item of items) headers.append(key, item);
    }
    return headers;
}

function headerRecord(headers: Headers): Record<string, string> {
    const record: Record<string, string> = {};
    headers.forEach((value, key) => {
        record[key] = value;
    });
    return record;
}

function headerText(value: string | string[] | undefined): string {
    if (Array.isArray(value)) return value.join(',');
    return value ?? '';
}

function devPath(pathname: string, search: string): string {
    const path = pathname.startsWith('/') ? pathname : `/${pathname}`;
    return `${path}${search}`;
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
