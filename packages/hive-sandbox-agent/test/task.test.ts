import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { connect as connectTcp, createServer } from 'node:net';
import path from 'node:path';

import { AGENT_ERROR_CODE } from '@onlook/hive-sandbox-contract';

import { AgentClient, expectError } from './client';
import { withAgent, withWorkspace } from './helpers';

const SECRET = 'super-secret-value';

const DEV_SERVER = `const port = Number(process.env.PORT);
Bun.serve({
    hostname: '127.0.0.1',
    port,
    fetch(req, server) {
        if (server.upgrade(req)) return undefined;
        return new Response('task-preview');
    },
    websocket: {
        message(ws, message) {
            ws.send(String(message));
        },
    },
});
`;

describe('dev task', () => {
    test('installs, reaches running, keeps logs, and restarts', async () => {
        const previous = process.env.SANDBOX_SESSION_SECRET;
        process.env.SANDBOX_SESSION_SECRET = SECRET;
        const devPort = await freePort();
        try {
            await withWorkspace(async (dir) => {
                await writeFile(path.join(dir, 'dev-server.ts'), DEV_SERVER);
                await withAgent(
                    dir,
                    async (agent, token) => {
                        const client = await connect(agent.port, token);
                        const seen = new Set<string>();
                        let state = '';
                        const start = Date.now();
                        while (Date.now() - start < 8000) {
                            const info = asRecord(
                                (await client.call('task.get', { id: 'dev' })).result,
                            );
                            state = String(info.state);
                            seen.add(state);
                            expect(info.command).toContain('bun ./dev-server.ts');
                            if (state === 'running') break;
                            await pause(40);
                        }
                        expect(seen.has('starting')).toBe(true);
                        expect(state).toBe('running');

                        const opened = asRecord(
                            (await client.call('task.open', { id: 'dev' })).result,
                        );
                        expect(opened.output).toContain('SETUP_OK');
                        // Watchpack takes a number as the interval in ms. For
                        // `true` it looks only every five seconds.
                        expect(opened.output).toContain('POLL:50\n');
                        expect(opened.output).toContain('SECRET:');
                        expect(String(opened.output)).not.toContain(SECRET);

                        const page = await httpExchange(agent.port, '/');
                        expect(page.status).toBe(200);
                        expect(page.body).toContain('task-preview');
                        expect(await wsEcho(agent.port, '/_next/webpack-hmr', 'ping')).toBe('ping');

                        client.close();
                        const again = await connect(agent.port, token);
                        const replay = asRecord(
                            (await again.call('task.open', { id: 'dev' })).result,
                        );
                        expect(replay.output).toContain('SETUP_OK');

                        expect((await again.call('task.stop', { id: 'dev' })).result).toEqual({
                            ok: true,
                        });
                        expect(
                            asRecord((await again.call('task.get', { id: 'dev' })).result).state,
                        ).toBe('stopped');
                        let down = await httpExchange(agent.port, '/');
                        const downStart = Date.now();
                        while (down.status !== 502 && Date.now() - downStart < 2000) {
                            await pause(40);
                            down = await httpExchange(agent.port, '/');
                        }
                        expect(down.status).toBe(502);
                        expect(down.body).toBe('dev server is not ready');

                        expect((await again.call('task.run', { id: 'dev' })).result).toEqual({
                            ok: true,
                        });
                        await waitState(again, 'running');
                        expect((await httpExchange(agent.port, '/')).status).toBe(200);

                        expect((await again.call('task.restart', { id: 'dev' })).result).toEqual({
                            ok: true,
                        });
                        await waitState(again, 'running');
                        const missing = await again.call('task.get', { id: 'other' });
                        expectError(missing, AGENT_ERROR_CODE.taskNotFound, 'task_not_found');
                        again.close();
                    },
                    {
                        startDevTask: true,
                        devPort,
                        devCommand:
                            'printf \'POLL:%s\\n\' "$WATCHPACK_POLLING"; printf \'SECRET:%s\\n\' "$SANDBOX_SESSION_SECRET"; exec bun ./dev-server.ts',
                        setupCommand: 'sleep 0.3 && mkdir -p node_modules && printf SETUP_OK\\n',
                    },
                );
            });
        } finally {
            restoreSecret(previous);
        }
    }, 20_000);

    test('installs before every start, even when node_modules is there', async () => {
        await withWorkspace(async (dir) => {
            await mkdir(path.join(dir, 'node_modules'));
            await writeFile(path.join(dir, 'dev-server.ts'), DEV_SERVER);
            await withAgent(
                dir,
                async (agent, token) => {
                    const client = await connect(agent.port, token);
                    await waitState(client, 'running');
                    await client.call('task.restart', { id: 'dev' });
                    await waitState(client, 'running');
                    const opened = asRecord((await client.call('task.open', { id: 'dev' })).result);
                    expect(String(opened.output).split('INSTALL_RAN').length - 1).toBe(2);
                    client.close();
                },
                {
                    startDevTask: true,
                    devPort: await freePort(),
                    devCommand: 'exec bun ./dev-server.ts',
                    setupCommand: 'echo INSTALL_RAN',
                },
            );
        });
    }, 15_000);

    test('starts with the packages that are there when the install fails', async () => {
        await withWorkspace(async (dir) => {
            await mkdir(path.join(dir, 'node_modules'));
            await writeFile(path.join(dir, 'dev-server.ts'), DEV_SERVER);
            await withAgent(
                dir,
                async (agent, token) => {
                    const client = await connect(agent.port, token);
                    await waitState(client, 'running');
                    const opened = asRecord((await client.call('task.open', { id: 'dev' })).result);
                    expect(opened.output).toContain('NO_NETWORK');
                    expect(opened.output).toContain('install failed');
                    client.close();
                },
                {
                    startDevTask: true,
                    devPort: await freePort(),
                    devCommand: 'exec bun ./dev-server.ts',
                    setupCommand: 'echo NO_NETWORK; exit 1',
                },
            );
        });
    }, 15_000);

    test('a failed install without any packages is an error', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(
                dir,
                async (agent, token) => {
                    const client = await connect(agent.port, token);
                    await waitState(client, 'error');
                    const opened = asRecord((await client.call('task.open', { id: 'dev' })).result);
                    expect(opened.output).toContain('SETUP_FAIL');
                    expect(String(opened.output)).not.toContain('DEV_STARTED');
                    client.close();
                },
                {
                    startDevTask: true,
                    devPort: await freePort(),
                    devCommand: 'printf DEV_STARTED\\n; sleep 30',
                    setupCommand: 'printf SETUP_FAIL\\n; exit 3',
                },
            );
        });
    }, 15_000);

    test('stays starting when another process already owns the dev port', async () => {
        const devPort = await freePort();
        const outsider = Bun.serve({
            hostname: '127.0.0.1',
            port: devPort,
            fetch() {
                return new Response('outsider');
            },
        });
        const lines: string[] = [];
        const previous = console.error;
        console.error = (...args: unknown[]) => {
            lines.push(args.map((item) => String(item)).join(' '));
            previous(...args);
        };
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent, token) => {
                        const client = await connect(agent.port, token);
                        await pause(1200);
                        const state = asRecord(
                            (await client.call('task.get', { id: 'dev' })).result,
                        ).state;
                        expect(state).toBe('starting');
                        if (
                            !lines.some((line) => line.includes(`port ${String(devPort)} is busy`))
                        ) {
                            throw new Error(JSON.stringify(lines));
                        }
                        const opened = asRecord(
                            (await client.call('task.open', { id: 'dev' })).result,
                        );
                        expect(String(opened.output)).toContain(`port ${String(devPort)} is busy`);
                        await client.call('task.stop', { id: 'dev' });
                        client.close();
                    },
                    {
                        startDevTask: true,
                        devPort,
                        devCommand: 'sleep 30',
                        setupCommand: 'mkdir -p node_modules',
                    },
                );
            });
        } finally {
            console.error = previous;
            void outsider.stop(true);
        }
    });

    test('task.setup returns a non-zero exit in the result', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(
                dir,
                async (agent, token) => {
                    const client = await connect(agent.port, token);
                    const setup = await client.call('task.setup', {});
                    expect(setup.error).toBeUndefined();
                    const result = asRecord(setup.result);
                    expect(result.exitCode).toBe(4);
                    expect(result.output).toContain('MANUAL');
                    expect(
                        asRecord((await client.call('task.get', { id: 'dev' })).result).state,
                    ).toBe('idle');
                    client.close();
                },
                { setupCommand: 'printf MANUAL\\n; exit 4' },
            );
        });
    });
});

function connect(port: number, token: string): Promise<AgentClient> {
    return AgentClient.connect(
        `ws://127.0.0.1:${String(port)}/_agent?token=${encodeURIComponent(token)}`,
    );
}

async function waitState(client: AgentClient, wanted: string): Promise<void> {
    const start = Date.now();
    for (;;) {
        const state = asRecord((await client.call('task.get', { id: 'dev' })).result).state;
        if (state === wanted) return;
        if (Date.now() - start > 8000) throw new Error(`state stayed ${String(state)}`);
        await pause(40);
    }
}

function pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function restoreSecret(previous: string | undefined): void {
    if (previous === undefined) delete process.env.SANDBOX_SESSION_SECRET;
    else process.env.SANDBOX_SESSION_SECRET = previous;
}

function asRecord(value: unknown): Record<string, unknown> {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return {};
}

function freePort(): Promise<number> {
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

function httpExchange(
    port: number,
    requestPath: string,
): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let settled = false;
        const socket = connectTcp(port, '127.0.0.1', () => {
            socket.write(
                `GET ${requestPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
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
            resolve({ status: Number(head.split(' ')[1]), body: split.slice(1).join('\r\n\r\n') });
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

function wsEcho(port: number, requestPath: string, payload: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${String(port)}${requestPath}`);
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
