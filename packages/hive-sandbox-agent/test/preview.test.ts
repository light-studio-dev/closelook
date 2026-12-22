import { describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { connect as connectTcp, createServer } from 'node:net';
import { gzipSync } from 'node:zlib';

import { SANDBOX_ID, withAgent, withWorkspace } from './helpers';

describe('preview gateway', () => {
    test('proxies HTTP and the HMR websocket, and rejects the wrong host', async () => {
        const upstream = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch(req, server) {
                const url = new URL(req.url);
                if (url.pathname === '/_next/webpack-hmr') {
                    if (server.upgrade(req)) return undefined;
                }
                const host = req.headers.get('host') ?? '';
                return new Response(`preview ${url.pathname}${url.search} host=${host}`);
            },
            websocket: {
                message(ws, message) {
                    ws.send(`hmr:${String(message)}`);
                },
            },
        });
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent) => {
                        const host = `${SANDBOX_ID}.sbx.localhost`;
                        const wrong = await httpExchange(agent.port, 'evil.example', '/');
                        expect(wrong.status).toBe(421);

                        const page = await httpExchange(agent.port, host, '/app?x=1');
                        expect(page.status).toBe(200);
                        expect(page.body).toContain('preview /app?x=1');
                        expect(page.body).toContain(`host=${host}`);

                        const echoed = await wsEcho(agent.port, host, '/_next/webpack-hmr', 'ping');
                        expect(echoed).toBe('hmr:ping');
                    },
                    {
                        previewHost: hostName(),
                        devPort: upstream.port ?? 0,
                    },
                );
            });
        } finally {
            void upstream.stop(true);
        }
    });

    test('returns a decoded body from a gzip upstream and does not follow a protocol-relative path', async () => {
        const plain = 'gzip-preview';
        const gzip = gzipSync(Buffer.from(plain));
        let sawAuthorization = false;
        const dev = createHttpServer((req, res) => {
            if (req.headers.authorization !== undefined) sawAuthorization = true;
            res.writeHead(200, {
                'content-type': 'text/plain',
                'content-encoding': 'gzip',
                'content-length': String(gzip.length),
            });
            res.end(gzip);
        });
        await listen(dev);
        const devPort = portOf(dev);
        let secretHits = 0;
        const secret = createHttpServer((_req, res) => {
            secretHits += 1;
            res.end('secret');
        });
        await listen(secret);
        const secretPort = portOf(secret);
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent) => {
                        const host = `${SANDBOX_ID}.sbx.localhost`;
                        const page = await rawRequest(
                            agent.port,
                            `GET /gzip HTTP/1.1\r\nHost: ${host}\r\nAccept-Encoding: gzip\r\nAuthorization: Bearer hs1.payload.signature\r\nConnection: close\r\n\r\n`,
                        );
                        expect(page.status).toBe(200);
                        expect(page.body).toBe(plain);
                        expect(page.head.toLowerCase()).not.toContain('content-encoding');
                        expect(sawAuthorization).toBe(false);

                        const relative = await rawRequest(
                            agent.port,
                            `GET //127.0.0.1:${String(secretPort)}/p HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
                        );
                        expect(relative.body).not.toContain('secret');
                        const slashed = await rawRequest(
                            agent.port,
                            `GET /\\\\127.0.0.1:${String(secretPort)}/p HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
                        );
                        expect(slashed.body).not.toContain('secret');
                        expect(secretHits).toBe(0);
                    },
                    { previewHost: hostName(), devPort },
                );
            });
        } finally {
            dev.close();
            secret.close();
        }
    });

    test('rejects a missing, duplicate, or odd Host and an empty preview host', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(
                dir,
                async (agent) => {
                    const host = `${SANDBOX_ID}.sbx.localhost`;
                    const missing = await rawRequest(
                        agent.port,
                        'GET / HTTP/1.1\r\nConnection: close\r\n\r\n',
                    );
                    expect(missing.status).toBe(400);
                    const duplicate = await rawRequest(
                        agent.port,
                        `GET / HTTP/1.1\r\nHost: ${host}\r\nHost: evil.example\r\nConnection: close\r\n\r\n`,
                    );
                    expect([400, 421]).toContain(duplicate.status);
                    const odd = await rawRequest(
                        agent.port,
                        'GET / HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n',
                    );
                    expect([400, 421]).toContain(odd.status);
                    expect(missing.body).not.toContain('Error:');
                },
                { previewHost: hostName(), devPort: 13521 },
            );
            await withAgent(
                dir,
                async (agent) => {
                    const closed = await httpExchange(
                        agent.port,
                        `${SANDBOX_ID}.sbx.localhost`,
                        '/',
                    );
                    expect(closed.status).toBe(421);
                },
                { previewHost: '', devPort: 13521 },
            );
        });
    });

    test('streams the first chunk before the upstream finishes and keeps a large body off the heap', async () => {
        let secondWrittenAt = 0;
        const streamer = createHttpServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: one\n\n');
            setTimeout(() => {
                secondWrittenAt = Date.now();
                res.end('data: two\n\n');
            }, 300);
        });
        await listen(streamer);
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent) => {
                        const host = `${SANDBOX_ID}.sbx.localhost`;
                        const firstAt = await firstChunkAt(agent.port, host);
                        expect(secondWrittenAt === 0 || firstAt < secondWrittenAt).toBe(true);
                    },
                    { previewHost: hostName(), devPort: portOf(streamer) },
                );
            });
        } finally {
            streamer.close();
        }

        const big = createHttpServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'application/octet-stream' });
            const chunk = Buffer.alloc(64 * 1024, 1);
            let left = 8 * 1024 * 1024;
            const write = (): void => {
                while (left > 0) {
                    const size = Math.min(chunk.length, left);
                    const slice = size === chunk.length ? chunk : chunk.subarray(0, size);
                    left -= size;
                    if (!res.write(slice)) {
                        res.once('drain', write);
                        return;
                    }
                }
                res.end();
            };
            write();
        });
        await listen(big);
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent) => {
                        const host = `${SANDBOX_ID}.sbx.localhost`;
                        const before = process.memoryUsage().heapUsed;
                        let peak = before;
                        const total = await readDiscarded(agent.port, host, () => {
                            peak = Math.max(peak, process.memoryUsage().heapUsed);
                        });
                        expect(total).toBeGreaterThanOrEqual(8 * 1024 * 1024);
                        // The server, the proxy, and the client share this process, so a few
                        // megabytes of socket buffers are normal. Holding the whole body is not.
                        expect(peak - before).toBeLessThan(12 * 1024 * 1024);
                    },
                    { previewHost: hostName(), devPort: portOf(big) },
                );
            });
        } finally {
            big.close();
        }
    });

    test('does not gunzip a gzip file that has no Content-Encoding, and names a bad gzip body', async () => {
        const packed = gzipSync(Buffer.from('plain-archive'));
        const files = createHttpServer((req, res) => {
            if (req.url === '/file.tgz') {
                res.writeHead(200, {
                    'content-type': 'application/gzip',
                    'content-length': String(packed.length),
                });
                res.end(packed);
                return;
            }
            res.writeHead(200, {
                'content-type': 'application/octet-stream',
                'content-encoding': 'gzip',
                'content-length': '4',
            });
            res.end(Buffer.from('nope'));
        });
        await listen(files);
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent) => {
                        const host = `${SANDBOX_ID}.sbx.localhost`;
                        const archive = await rawBuffer(
                            agent.port,
                            `GET /file.tgz HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
                        );
                        expect(archive.status).toBe(200);
                        expect(archive.body.length).toBe(packed.length);
                        expect(archive.body.subarray(0, 2).equals(packed.subarray(0, 2))).toBe(
                            true,
                        );

                        const bad = await rawRequest(
                            agent.port,
                            `GET /bad.gz HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
                        );
                        expect(bad.body).not.toBe('dev server is not ready');
                        if (bad.status === 502) expect(bad.body).toContain('gzip');
                    },
                    { previewHost: hostName(), devPort: portOf(files) },
                );
            });
        } finally {
            files.close();
        }
    });

    test('passes the Authorization header of the site on', async () => {
        const dev = createHttpServer((req, res) => {
            res.end(`got ${req.headers.authorization ?? 'nothing'}`);
        });
        await listen(dev);
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent) => {
                        const reply = await fetch(`http://127.0.0.1:${String(agent.port)}/api`, {
                            headers: { host: hostName(), authorization: 'Bearer site-token' },
                        });
                        expect(await reply.text()).toBe('got Bearer site-token');
                    },
                    { previewHost: hostName(), devPort: portOf(dev) },
                );
            });
        } finally {
            dev.close();
        }
    });

    test('passes on a refresh message larger than the queue limit', async () => {
        const update = 'x'.repeat(3 * 1024 * 1024);
        const upstream = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch(req, server) {
                return server.upgrade(req) ? undefined : new Response('no');
            },
            websocket: {
                message(ws) {
                    ws.send(update);
                },
            },
        });
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent) => {
                        const Socket = WebSocket as unknown as new (
                            url: string,
                            options: Bun.WebSocketOptions,
                        ) => WebSocket;
                        const socket = new Socket(
                            `ws://127.0.0.1:${String(agent.port)}/_next/webpack-hmr`,
                            { headers: { Host: hostName() } },
                        );
                        const received = await new Promise<string>((resolve) => {
                            socket.addEventListener('open', () => {
                                socket.send('change');
                            });
                            socket.addEventListener('message', (event) => {
                                resolve(`${String(String(event.data).length)} characters`);
                            });
                            socket.addEventListener('close', (event) => {
                                resolve(`closed ${String(event.code)}`);
                            });
                        });
                        expect(received).toBe(`${String(update.length)} characters`);
                        socket.close();
                    },
                    { previewHost: hostName(), devPort: upstream.port ?? 0 },
                );
            });
        } finally {
            void upstream.stop(true);
        }
    });

    test('forwards each Set-Cookie header separately', async () => {
        const cookies = createHttpServer((_req, res) => {
            res.writeHead(200, {
                'content-type': 'text/plain',
                'set-cookie': ['a=1', 'b=2', 'c=3'],
            });
            res.end('ok');
        });
        await listen(cookies);
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent) => {
                        const host = `${SANDBOX_ID}.sbx.localhost`;
                        const page = await rawRequest(
                            agent.port,
                            `GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
                        );
                        expect(page.status).toBe(200);
                        const lines = page.head
                            .split('\r\n')
                            .filter((line) => line.toLowerCase().startsWith('set-cookie:'))
                            .map((line) => line.toLowerCase());
                        expect(lines).toEqual([
                            'set-cookie: a=1',
                            'set-cookie: b=2',
                            'set-cookie: c=3',
                        ]);
                    },
                    { previewHost: hostName(), devPort: portOf(cookies) },
                );
            });
        } finally {
            cookies.close();
        }
    });

    test('keeps the upstream content-length on HEAD and rejects a duplicate Host', async () => {
        let sawProxyAuthorization = false;
        const head = createHttpServer((req, res) => {
            if (req.headers['proxy-authorization'] !== undefined) sawProxyAuthorization = true;
            res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '40' });
            if (req.method === 'HEAD') {
                res.end();
                return;
            }
            res.end('x'.repeat(40));
        });
        await listen(head);
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent) => {
                        const host = `${SANDBOX_ID}.sbx.localhost`;
                        const probed = await rawRequest(
                            agent.port,
                            `HEAD / HTTP/1.1\r\nHost: ${host}\r\nProxy-Authorization: Basic c2VjcmV0\r\nConnection: close\r\n\r\n`,
                        );
                        expect(sawProxyAuthorization).toBe(false);
                        expect(probed.status).toBe(200);
                        expect(probed.head.toLowerCase()).toContain('content-length: 40');
                        const duplicate = await rawRequest(
                            agent.port,
                            `GET / HTTP/1.1\r\nHost: ${host}\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
                        );
                        expect(duplicate.status).toBe(400);
                        expect(duplicate.body).not.toContain('TypeError');
                    },
                    { previewHost: hostName(), devPort: portOf(head) },
                );
            });
        } finally {
            head.close();
        }
    });

    test('forwards POST bodies of both framings in full', async () => {
        const upload = createHttpServer((req, res) => {
            const hash = createHash('sha256');
            let total = 0;
            req.on('data', (chunk: Buffer) => {
                total += chunk.length;
                hash.update(chunk);
            });
            req.on('end', () => {
                const body = JSON.stringify({
                    total,
                    hash: hash.digest('hex'),
                    contentLength: req.headers['content-length'] ?? null,
                    transferEncoding: req.headers['transfer-encoding'] ?? null,
                });
                res.writeHead(200, {
                    'content-type': 'application/json',
                    'content-length': String(Buffer.byteLength(body)),
                });
                res.end(body);
            });
        });
        await listen(upload);
        const blob = randomBytes(20 * 1024 * 1024);
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent) => {
                        const host = `${SANDBOX_ID}.sbx.localhost`;
                        const sizes = [
                            512 * 1024,
                            2 * 1024 * 1024,
                            5 * 1024 * 1024,
                            20 * 1024 * 1024,
                        ];
                        for (const size of sizes) {
                            const body = blob.subarray(0, size);
                            const digest = createHash('sha256').update(body).digest('hex');
                            const counted = await postBytes(agent.port, host, body, 'length');
                            expect(counted.total).toBe(size);
                            expect(counted.hash).toBe(digest);
                            expect(counted.contentLength).toBe(String(size));
                            const chunked = await postBytes(agent.port, host, body, 'chunked');
                            expect(chunked.total).toBe(size);
                            expect(chunked.hash).toBe(digest);
                        }
                    },
                    { previewHost: hostName(), devPort: portOf(upload) },
                );
            });
        } finally {
            upload.close();
        }
    }, 60_000);

    test('aborts the upstream when the preview client disconnects', async () => {
        const total = 32 * 1024 * 1024;
        let sent = 0;
        let upstreamClosed = false;
        const flood = createHttpServer((req, res) => {
            req.on('aborted', () => {
                upstreamClosed = true;
            });
            req.on('close', () => {
                if (sent < total) upstreamClosed = true;
            });
            res.writeHead(200, { 'content-type': 'application/octet-stream' });
            // Slow enough that the client can hang up before the body finishes,
            // fast enough that a proxy which buffers the whole response still
            // pulls well past a single window.
            const chunk = Buffer.alloc(64 * 1024, 9);
            const write = (): void => {
                if (res.destroyed || sent >= total) {
                    if (sent >= total) res.end();
                    return;
                }
                const ok = res.write(chunk);
                sent += chunk.length;
                if (!ok) res.once('drain', write);
                else setTimeout(write, 5);
            };
            write();
        });
        await listen(flood);
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent) => {
                        const host = `${SANDBOX_ID}.sbx.localhost`;
                        const socket = await openGet(agent.port, host, '/flood');
                        const before = process.memoryUsage().rss;
                        socket.destroy();
                        const start = Date.now();
                        while (!upstreamClosed && Date.now() - start < 2000) await pause(20);
                        expect(upstreamClosed).toBe(true);
                        expect(sent).toBeLessThan(total);
                        expect(process.memoryUsage().rss - before).toBeLessThan(32 * 1024 * 1024);
                    },
                    { previewHost: hostName(), devPort: portOf(flood) },
                );
            });
        } finally {
            flood.close();
        }
    });

    test('treats an empty gzip body as empty, and rejects two different Host headers', async () => {
        const empty = createHttpServer((req, res) => {
            if (req.url === '/empty') {
                res.writeHead(204, { 'content-encoding': 'gzip' });
                res.end();
                return;
            }
            res.writeHead(304, { 'content-encoding': 'gzip' });
            res.end();
        });
        await listen(empty);
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent) => {
                        const host = `${SANDBOX_ID}.sbx.localhost`;
                        const noContent = await rawRequest(
                            agent.port,
                            `GET /empty HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
                        );
                        expect(noContent.status).toBe(204);
                        expect(noContent.body).not.toContain('gzip');
                        const notModified = await rawRequest(
                            agent.port,
                            `GET /cached HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
                        );
                        expect(notModified.status).toBe(304);
                        expect(notModified.body).not.toContain('dev server is not ready');
                        const split = await rawRequest(
                            agent.port,
                            `GET / HTTP/1.1\r\nHost: ${host}:${String(agent.port)}\r\nHost: evil.example\r\nConnection: close\r\n\r\n`,
                        );
                        expect(split.status).toBe(400);
                        expect(split.body).not.toContain('TypeError');
                    },
                    { previewHost: hostName(), devPort: portOf(empty) },
                );
            });
        } finally {
            empty.close();
        }
    });

    test('waits for a page that needs more than ten seconds to answer', async () => {
        // The first compile on one CPU can take this long, and no byte moves
        // until it is done. Bun.serve drops such a connection by default.
        const dev = createHttpServer((_req, res) => {
            setTimeout(() => {
                res.end('slow page');
            }, 13_000);
        });
        await listen(dev);
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent) => {
                        const page = await httpExchange(agent.port, hostName(), '/', 18_000);
                        expect(page.status).toBe(200);
                        expect(page.body).toContain('slow page');
                    },
                    { previewHost: hostName(), devPort: portOf(dev) },
                );
            });
        } finally {
            dev.close();
        }
    }, 25_000);

    test('answers 502 when the dev server ends in the middle of the headers', async () => {
        const dev = createServer((socket) => {
            socket.on('error', () => undefined);
            socket.once('data', () => {
                socket.end('HTTP/1.1 200 OK\r\nContent-Ty');
            });
        });
        await new Promise<void>((resolve) => {
            dev.listen(0, '127.0.0.1', resolve);
        });
        const address = dev.address();
        const devPort = typeof address === 'object' && address !== null ? address.port : 0;
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent) => {
                        const page = await httpExchange(agent.port, hostName(), '/');
                        expect(page.status).toBe(502);
                    },
                    { previewHost: hostName(), devPort },
                );
            });
        } finally {
            dev.close();
        }
    });

    test('answers 502 until the dev port accepts a connection', async () => {
        const devPort = await closedPort();
        await withWorkspace(async (dir) => {
            await withAgent(
                dir,
                async (agent) => {
                    const host = `${SANDBOX_ID}.sbx.localhost`;
                    const down = await httpExchange(agent.port, host, '/');
                    expect(down.status).toBe(502);
                    expect(down.body).toBe('dev server is not ready');
                },
                { previewHost: `${SANDBOX_ID}.sbx.localhost`, devPort },
            );
        });
    });
});

function hostName(): string {
    return `${SANDBOX_ID}.sbx.localhost`;
}

function httpExchange(
    port: number,
    host: string,
    requestPath: string,
    timeoutMs = 2000,
): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let settled = false;
        const socket = connectTcp(port, '127.0.0.1', () => {
            socket.write(
                `GET ${requestPath} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
            );
        });
        const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            const raw = Buffer.concat(chunks).toString('utf8');
            const split = raw.split('\r\n\r\n');
            const head = split[0] ?? '';
            resolve({
                status: Number(head.split(' ')[1]),
                body: split.slice(1).join('\r\n\r\n'),
            });
        };
        const timer = setTimeout(finish, timeoutMs);
        socket.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            const raw = Buffer.concat(chunks);
            const marker = raw.indexOf('\r\n\r\n');
            if (marker === -1) return;
            const head = raw.subarray(0, marker).toString('utf8');
            const match = /content-length:\s*(\d+)/i.exec(head);
            if (match?.[1] !== undefined && raw.length >= marker + 4 + Number(match[1])) finish();
        });
        socket.on('end', finish);
        socket.on('error', (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
        });
    });
}

function wsEcho(port: number, host: string, requestPath: string, payload: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const Socket = WebSocket as unknown as new (
            target: string,
            socketOptions?: Bun.WebSocketOptions,
        ) => WebSocket;
        const ws = new Socket(`ws://127.0.0.1:${String(port)}${requestPath}`, {
            headers: { Host: host },
        });
        const timer = setTimeout(() => {
            ws.close();
            reject(new Error('websocket timed out'));
        }, 3000);
        ws.addEventListener('open', () => {
            ws.send(payload);
        });
        ws.addEventListener('message', (event) => {
            clearTimeout(timer);
            resolve(String(event.data));
            ws.close();
        });
        ws.addEventListener('error', () => {
            clearTimeout(timer);
            reject(new Error('websocket error'));
        });
    });
}

function decodeChunked(raw: Buffer): Buffer {
    const parts: Buffer[] = [];
    let offset = 0;
    const text = raw.toString('latin1');
    while (offset < text.length) {
        const lineEnd = text.indexOf('\r\n', offset);
        if (lineEnd === -1) break;
        const size = Number.parseInt(text.slice(offset, lineEnd), 16);
        if (!Number.isFinite(size) || size === 0) break;
        const start = lineEnd + 2;
        parts.push(Buffer.from(text.slice(start, start + size), 'latin1'));
        offset = start + size + 2;
    }
    return Buffer.concat(parts);
}

function rawBuffer(port: number, request: string): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let settled = false;
        const socket = connectTcp(port, '127.0.0.1', () => {
            socket.write(request);
        });
        const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            const raw = Buffer.concat(chunks);
            const marker = raw.indexOf('\r\n\r\n');
            const head =
                marker === -1 ? raw.toString('utf8') : raw.subarray(0, marker).toString('utf8');
            const body = marker === -1 ? Buffer.alloc(0) : raw.subarray(marker + 4);
            resolve({ status: Number(head.split(' ')[1]), body });
        };
        const timer = setTimeout(finish, 2000);
        socket.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
        });
        socket.on('end', finish);
        socket.on('error', (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
        });
    });
}

function rawRequest(
    port: number,
    request: string,
): Promise<{ status: number; head: string; body: string }> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let settled = false;
        const socket = connectTcp(port, '127.0.0.1', () => {
            socket.write(request);
        });
        const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            const raw = Buffer.concat(chunks);
            const marker = raw.indexOf('\r\n\r\n');
            const head =
                marker === -1 ? raw.toString('utf8') : raw.subarray(0, marker).toString('utf8');
            const rest = marker === -1 ? Buffer.alloc(0) : raw.subarray(marker + 4);
            const body = /transfer-encoding:\s*chunked/i.test(head)
                ? decodeChunked(rest).toString('utf8')
                : rest.toString('utf8');
            resolve({
                status: Number(head.split(' ')[1]),
                head,
                body,
            });
        };
        const timer = setTimeout(finish, 2000);
        socket.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            const raw = Buffer.concat(chunks);
            const marker = raw.indexOf('\r\n\r\n');
            if (marker === -1) return;
            const head = raw.subarray(0, marker).toString('utf8');
            const match = /content-length:\s*(\d+)/i.exec(head);
            if (match?.[1] !== undefined && raw.length >= marker + 4 + Number(match[1])) finish();
            if (
                /transfer-encoding:\s*chunked/i.test(head) &&
                raw.subarray(marker + 4).includes('\r\n0\r\n')
            ) {
                finish();
            }
        });
        socket.on('end', finish);
        socket.on('error', (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
        });
    });
}

function firstChunkAt(port: number, host: string): Promise<number> {
    return new Promise((resolve, reject) => {
        const socket = connectTcp(port, '127.0.0.1', () => {
            socket.write(`GET /events HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
        });
        let buf = '';
        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error('no streamed chunk'));
        }, 2000);
        socket.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            if (buf.includes('data: one')) {
                clearTimeout(timer);
                socket.destroy();
                resolve(Date.now());
            }
        });
        socket.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

function readDiscarded(port: number, host: string, onChunk: () => void): Promise<number> {
    return new Promise((resolve, reject) => {
        const socket = connectTcp(port, '127.0.0.1', () => {
            socket.write(`GET /big HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
        });
        let total = 0;
        let pending = Buffer.alloc(0);
        let headerDone = false;
        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error(`short read ${String(total)}`));
        }, 15000);
        socket.on('data', (chunk: Buffer) => {
            onChunk();
            if (!headerDone) {
                pending = Buffer.concat([pending, chunk]);
                const marker = pending.indexOf('\r\n\r\n');
                if (marker === -1) return;
                headerDone = true;
                total += pending.length - (marker + 4);
                pending = Buffer.alloc(0);
            } else {
                total += chunk.length;
            }
            if (total >= 8 * 1024 * 1024) {
                clearTimeout(timer);
                socket.destroy();
                resolve(total);
            }
        });
        socket.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

function listen(server: ReturnType<typeof createHttpServer>): Promise<void> {
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            resolve();
        });
    });
}

function portOf(server: ReturnType<typeof createHttpServer>): number {
    const address = server.address();
    return typeof address === 'object' && address !== null ? address.port : 0;
}

interface UploadReport {
    total: number;
    hash: string;
    contentLength: string | null;
    transferEncoding: string | null;
}

function pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function postBytes(
    port: number,
    host: string,
    body: Buffer,
    framing: 'length' | 'chunked',
): Promise<UploadReport> {
    const head =
        framing === 'length'
            ? `POST /up HTTP/1.1\r\nHost: ${host}\r\nContent-Length: ${String(body.length)}\r\nConnection: close\r\n\r\n`
            : `POST /up HTTP/1.1\r\nHost: ${host}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n`;
    const payload = framing === 'length' ? body : encodeChunks(body);
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let settled = false;
        const socket = connectTcp(port, '127.0.0.1', () => {
            socket.write(head);
            writeBuffer(socket, payload).catch(reject);
        });
        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error(`upload timed out after ${String(body.length)} bytes (${framing})`));
        }, 20000);
        const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const raw = Buffer.concat(chunks);
            const marker = raw.indexOf('\r\n\r\n');
            const headText = marker === -1 ? '' : raw.subarray(0, marker).toString('utf8');
            const rest = marker === -1 ? Buffer.alloc(0) : raw.subarray(marker + 4);
            const match = /content-length:\s*(\d+)/i.exec(headText);
            const size = match?.[1] === undefined ? rest.length : Number(match[1]);
            const json = JSON.parse(rest.subarray(0, size).toString('utf8')) as UploadReport;
            resolve(json);
        };
        socket.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            const raw = Buffer.concat(chunks);
            const marker = raw.indexOf('\r\n\r\n');
            if (marker === -1) return;
            const headText = raw.subarray(0, marker).toString('utf8');
            const match = /content-length:\s*(\d+)/i.exec(headText);
            if (match?.[1] !== undefined && raw.length >= marker + 4 + Number(match[1])) {
                socket.destroy();
                finish();
            }
        });
        socket.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

function encodeChunks(body: Buffer): Buffer {
    const parts: Buffer[] = [];
    const step = 64 * 1024;
    for (let offset = 0; offset < body.length; offset += step) {
        const slice = body.subarray(offset, Math.min(body.length, offset + step));
        parts.push(Buffer.from(`${slice.length.toString(16)}\r\n`));
        parts.push(slice);
        parts.push(Buffer.from('\r\n'));
    }
    parts.push(Buffer.from('0\r\n\r\n'));
    return Buffer.concat(parts);
}

function writeBuffer(socket: ReturnType<typeof connectTcp>, data: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
        let offset = 0;
        const write = (): void => {
            while (offset < data.length) {
                const slice = data.subarray(offset, Math.min(data.length, offset + 64 * 1024));
                const ok = socket.write(slice);
                offset += slice.length;
                if (!ok) {
                    socket.once('drain', write);
                    return;
                }
            }
            resolve();
        };
        socket.once('error', reject);
        write();
    });
}

function openGet(
    port: number,
    host: string,
    requestPath: string,
): Promise<ReturnType<typeof connectTcp>> {
    return new Promise((resolve, reject) => {
        let pending = Buffer.alloc(0);
        const socket = connectTcp(port, '127.0.0.1', () => {
            socket.write(
                `GET ${requestPath} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
            );
        });
        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error('timed out waiting for response headers'));
        }, 3000);
        socket.on('data', (chunk: Buffer) => {
            pending = Buffer.concat([pending, chunk]);
            if (!pending.includes('\r\n\r\n')) return;
            clearTimeout(timer);
            socket.pause();
            resolve(socket);
        });
        socket.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

function closedPort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const listener = createServer();
        listener.listen(0, '127.0.0.1', () => {
            const address = listener.address();
            const port = typeof address === 'object' && address !== null ? address.port : 0;
            listener.close((error) => {
                if (error) reject(error);
                else resolve(port);
            });
        });
    });
}
