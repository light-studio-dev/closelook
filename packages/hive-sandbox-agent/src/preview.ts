import { connect as connectTcp } from 'node:net';
import { createGunzip } from 'node:zlib';
import type { Socket } from 'node:net';
import type { Gunzip } from 'node:zlib';

import { SESSION_TOKEN_PREFIX } from '@onlook/hive-sandbox-contract';

import { probePort } from './proc';

const SEND_HIGH_WATER = 1024 * 1024;
const QUEUE_LIMIT = 1024 * 1024;
/** Bytes of response body queued toward a slow client before the upstream pauses. */
const RESPONSE_HIGH_WATER = 64 * 1024;

/** A session token of the agent. Any other `Authorization` belongs to the site. */
const AGENT_AUTHORIZATION = new RegExp(`^bearer\\s+${SESSION_TOKEN_PREFIX}\\.`, 'i');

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
        // The limit is for what piles up. One large message may always pass.
        if (current > 0 && current + size > QUEUE_LIMIT) return false;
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
    return new Promise((resolve) => {
        let settled = false;
        const finish = (response: Response): void => {
            if (settled) return;
            settled = true;
            resolve(response);
        };
        const socket = connectTcp(devPort, '127.0.0.1');
        const fail = (): void => {
            socket.destroy();
            finish(notReady());
        };
        socket.on('error', fail);
        if (req.signal.aborted) {
            fail();
            return;
        }
        req.signal.addEventListener(
            'abort',
            () => {
                socket.destroy();
            },
            { once: true },
        );
        socket.once('connect', () => {
            writeBuffer(socket, Buffer.from(requestHead(req, path)))
                .then(() => writeBody(socket, req))
                .catch(fail);
            readUpstream(socket, req, finish, fail);
        });
    });
}

/**
 * Write the request ourselves. Bun's `http.request` turns a series of writes
 * into `Transfer-Encoding: chunked` and drops Content-Length, and it also
 * reads a response to completion even when the stream is paused.
 */
function requestHead(req: Request, path: string): string {
    const lines = [`${req.method} ${path} HTTP/1.1`];
    const host = req.headers.get('host');
    if (host !== null) {
        lines.push(`Host: ${host}`);
        lines.push(`X-Forwarded-Host: ${host}`);
    }
    lines.push('X-Forwarded-Proto: http');
    lines.push('Accept-Encoding: identity');
    lines.push('Connection: close');
    const skip = new Set([
        ...HOP_BY_HOP,
        'host',
        'content-length',
        'accept-encoding',
        'proxy-authorization',
        'x-forwarded-for',
        'x-forwarded-host',
        'x-forwarded-proto',
    ]);
    req.headers.forEach((value, key) => {
        if (skip.has(key.toLowerCase())) return;
        if (key.toLowerCase() === 'authorization' && AGENT_AUTHORIZATION.test(value)) return;
        lines.push(`${key}: ${value}`);
    });
    const hasBody = requestHasBody(req);
    const length = req.headers.get('content-length');
    if (hasBody && length !== null) lines.push(`Content-Length: ${length}`);
    else if (hasBody) lines.push('Transfer-Encoding: chunked');
    return `${lines.join('\r\n')}\r\n\r\n`;
}

function requestHasBody(req: Request): boolean {
    return req.method !== 'GET' && req.method !== 'HEAD' && req.body !== null;
}

function writeBody(socket: Socket, req: Request): Promise<void> {
    if (!requestHasBody(req) || req.body === null) return Promise.resolve();
    const chunked = req.headers.get('content-length') === null;
    const reader = req.body.getReader();
    const pump = (): Promise<void> =>
        reader.read().then(({ done, value }) => {
            if (done) {
                if (!chunked) return Promise.resolve();
                return writeBuffer(socket, Buffer.from('0\r\n\r\n'));
            }
            if (value === undefined || value.byteLength === 0) return pump();
            const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            const frame = chunked
                ? Buffer.concat([
                      Buffer.from(`${bytes.length.toString(16)}\r\n`),
                      bytes,
                      Buffer.from('\r\n'),
                  ])
                : bytes;
            return writeBuffer(socket, frame).then(pump);
        });
    return pump();
}

function writeBuffer(socket: Socket, data: Buffer): Promise<void> {
    if (socket.destroyed) return Promise.reject(new Error('socket closed'));
    const step = 64 * 1024;
    let offset = 0;
    const write = (): Promise<void> => {
        while (offset < data.length) {
            const end = Math.min(data.length, offset + step);
            const slice = data.subarray(offset, end);
            offset = end;
            if (!socket.write(slice)) {
                return new Promise((resolve) => {
                    socket.once('drain', () => {
                        resolve(write());
                    });
                });
            }
        }
        return Promise.resolve();
    };
    return write();
}

function readUpstream(
    socket: Socket,
    req: Request,
    finish: (response: Response) => void,
    fail: () => void,
): void {
    let header = Buffer.alloc(0);
    let complete = false;
    const onData = (chunk: Buffer): void => {
        header = Buffer.concat([header, chunk]);
        const marker = header.indexOf('\r\n\r\n');
        if (marker === -1) {
            if (header.length > 64 * 1024) fail();
            return;
        }
        complete = true;
        socket.off('data', onData);
        const text = header.subarray(0, marker).toString('utf8');
        const rest = header.subarray(marker + 4);
        let parsed: { status: number; headers: UpstreamHeaders };
        try {
            parsed = parseHead(text);
        } catch {
            fail();
            return;
        }
        openUpstream(socket, req, parsed, rest, finish, fail);
    };
    socket.on('data', onData);
    socket.on('end', () => {
        // The dev server went away before, or in the middle of, the headers.
        if (!complete) fail();
    });
}

function openUpstream(
    socket: Socket,
    req: Request,
    parsed: { status: number; headers: UpstreamHeaders },
    rest: Buffer,
    finish: (response: Response) => void,
    fail: () => void,
): void {
    const gzip = headerJoined(parsed.headers, 'content-encoding').toLowerCase().includes('gzip');
    const keepLength = req.method === 'HEAD' || !statusHasBody(parsed.status);
    const headers = clientHeaders(parsed.headers, keepLength && !gzip);
    const destroy = (): void => {
        socket.destroy();
    };
    if (req.method === 'HEAD' || !statusHasBody(parsed.status)) {
        destroy();
        finish(new Response(null, { status: parsed.status, headers }));
        return;
    }
    const source = new BodySource(socket, parsed.headers, rest);
    if (!gzip || headerJoined(parsed.headers, 'content-length') === '0') {
        finish(new Response(byteStream(source, destroy), { status: parsed.status, headers }));
        return;
    }
    inflate(source, destroy).then(
        (opened) => {
            if (opened.kind === 'empty') {
                finish(new Response(null, { status: parsed.status, headers }));
                return;
            }
            if (opened.kind === 'bad') {
                destroy();
                finish(text('upstream gzip decode failed', 502));
                return;
            }
            finish(
                new Response(byteStream(source, destroy, opened.first), {
                    status: parsed.status,
                    headers,
                }),
            );
        },
        () => {
            fail();
        },
    );
}

function statusHasBody(status: number): boolean {
    return status !== 204 && status !== 304;
}

/**
 * Raw body bytes from the upstream socket. The socket stays paused until the
 * client pulls, so a stalled browser stops the dev server too.
 */
class BodySource {
    private readonly queue: Buffer[] = [];
    private raw = Buffer.alloc(0);
    private ended = false;
    private waiter: (() => void) | null = null;
    private readonly chunked: boolean;
    private remaining: number | null;
    private need: number | null = null;
    private readonly gunzip: Gunzip | null = null;
    private gzipBytes = 0;

    constructor(
        private readonly socket: Socket,
        headers: UpstreamHeaders,
        initial: Buffer,
    ) {
        this.chunked = headerJoined(headers, 'transfer-encoding').toLowerCase().includes('chunked');
        const length = headerJoined(headers, 'content-length');
        this.remaining = !this.chunked && length !== '' ? Number(length) : null;
        if (headerJoined(headers, 'content-encoding').toLowerCase().includes('gzip')) {
            this.gunzip = createGunzip();
            this.gunzip.on('data', (chunk: Buffer) => {
                this.queue.push(chunk);
                this.wake();
            });
            this.gunzip.on('error', () => {
                this.ended = true;
                this.wake();
            });
        }
        socket.on('data', (chunk: Buffer) => {
            this.ingest(chunk);
            socket.pause();
            this.wake();
        });
        socket.on('end', () => {
            this.finishInput();
            this.wake();
        });
        socket.on('error', () => {
            this.ended = true;
            this.wake();
        });
        if (initial.length > 0) this.ingest(initial);
        socket.pause();
    }

    /** First inflated byte, an empty body, or a gzip failure. Non-gzip resolves empty. */
    firstInflated(): Promise<'empty' | 'bad' | Buffer> {
        if (this.gunzip === null) return Promise.resolve('empty');
        return new Promise((resolve) => {
            const look = (): void => {
                if (this.queue.length > 0) {
                    const chunk = this.queue.shift();
                    resolve(chunk ?? 'empty');
                    return;
                }
                if (this.gzipBytes === 0 && this.ended) {
                    resolve('empty');
                    return;
                }
                if (this.ended) {
                    resolve('bad');
                    return;
                }
                this.waiter = look;
                if (this.socket.isPaused()) this.socket.resume();
            };
            look();
        });
    }

    pull(): Promise<Buffer | null> {
        return new Promise((resolve) => {
            const take = (): void => {
                const chunk = this.queue.shift();
                if (chunk !== undefined) {
                    resolve(chunk);
                    return;
                }
                if (this.ended) {
                    resolve(null);
                    return;
                }
                this.waiter = take;
                if (this.socket.isPaused()) this.socket.resume();
            };
            take();
        });
    }

    private wake(): void {
        const waiter = this.waiter;
        this.waiter = null;
        waiter?.();
    }

    private ingest(chunk: Buffer): void {
        if (this.chunked) this.ingestChunked(chunk);
        else if (this.remaining !== null) {
            if (!Number.isFinite(this.remaining)) {
                this.pushBody(chunk);
                return;
            }
            const take = Math.min(this.remaining, chunk.length);
            if (take > 0) this.pushBody(Buffer.from(chunk.subarray(0, take)));
            this.remaining -= take;
            if (this.remaining <= 0) this.finishInput();
        } else {
            this.pushBody(chunk);
        }
    }

    private ingestChunked(chunk: Buffer): void {
        const piece = Buffer.from(chunk);
        this.raw = this.raw.length === 0 ? piece : Buffer.concat([this.raw, piece]);
        for (;;) {
            if (this.need === null) {
                const nl = this.raw.indexOf('\r\n');
                if (nl === -1) return;
                const line = this.raw.subarray(0, nl).toString('utf8');
                this.raw = this.raw.subarray(nl + 2);
                const size = Number.parseInt(line.split(';')[0] ?? '', 16);
                if (!Number.isFinite(size)) {
                    this.ended = true;
                    return;
                }
                if (size === 0) {
                    this.finishInput();
                    return;
                }
                this.need = size;
            }
            if (this.raw.length < this.need + 2) return;
            this.pushBody(this.raw.subarray(0, this.need));
            this.raw = this.raw.subarray(this.need + 2);
            this.need = null;
        }
    }

    private pushBody(chunk: Buffer): void {
        if (chunk.length === 0) return;
        if (this.gunzip === null) {
            this.queue.push(chunk);
            return;
        }
        this.gzipBytes += chunk.length;
        this.gunzip.write(chunk);
    }

    private inputDone = false;

    private finishInput(): void {
        if (this.inputDone) return;
        this.inputDone = true;
        if (this.gunzip !== null && this.gzipBytes > 0) {
            this.gunzip.once('end', () => {
                this.ended = true;
                this.wake();
            });
            this.gunzip.end();
            return;
        }
        this.ended = true;
    }
}

function inflate(
    source: BodySource,
    destroy: () => void,
): Promise<{ kind: 'empty' } | { kind: 'bad' } | { kind: 'data'; first: Buffer }> {
    return source.firstInflated().then((result) => {
        if (result === 'empty') return { kind: 'empty' };
        if (result === 'bad') {
            destroy();
            return { kind: 'bad' };
        }
        return { kind: 'data', first: result };
    });
}

function byteStream(
    source: BodySource,
    destroy: () => void,
    initial?: Buffer,
): ReadableStream<Uint8Array> {
    let pending = initial;
    return new ReadableStream<Uint8Array>(
        {
            pull(controller) {
                if (pending !== undefined) {
                    const first = pending;
                    pending = undefined;
                    controller.enqueue(first);
                    if ((controller.desiredSize ?? 0) <= 0) return;
                }
                return source.pull().then((chunk) => {
                    if (chunk === null || chunk.length === 0) {
                        try {
                            controller.close();
                        } catch {
                            /* Already closed. */
                        }
                        return;
                    }
                    controller.enqueue(chunk);
                });
            },
            cancel() {
                destroy();
            },
        },
        {
            highWaterMark: RESPONSE_HIGH_WATER,
            size(chunk) {
                return chunk?.byteLength ?? 0;
            },
        },
    );
}

/** Repeated headers stay as a list. Joining them would merge `Set-Cookie`. */
type UpstreamHeaders = Record<string, string[]>;

function headerJoined(headers: UpstreamHeaders, name: string): string {
    return (headers[name] ?? []).join(', ');
}

function parseHead(text: string): { status: number; headers: UpstreamHeaders } {
    const lines = text.split('\r\n');
    const statusLine = lines[0] ?? '';
    const status = Number(statusLine.split(' ')[1] ?? '502');
    const headers: UpstreamHeaders = {};
    for (const line of lines.slice(1)) {
        const index = line.indexOf(':');
        if (index === -1) continue;
        const key = line.slice(0, index).trim().toLowerCase();
        const value = line.slice(index + 1).trim();
        const list = headers[key] ?? [];
        list.push(value);
        headers[key] = list;
    }
    return { status, headers };
}

function clientHeaders(raw: UpstreamHeaders, keepLength: boolean): Headers {
    const headers = new Headers();
    for (const [key, values] of Object.entries(raw)) {
        if (HOP_BY_HOP.includes(key) || key === 'content-encoding' || key === 'transfer-encoding') {
            continue;
        }
        if (key === 'content-length' && !keepLength) continue;
        for (const value of values) headers.append(key, value);
    }
    return headers;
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
