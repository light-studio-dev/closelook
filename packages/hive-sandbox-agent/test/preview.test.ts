import { connect as connectTcp, createServer } from 'node:net';
import { describe, expect, test } from 'bun:test';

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
        const timer = setTimeout(finish, 2000);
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
