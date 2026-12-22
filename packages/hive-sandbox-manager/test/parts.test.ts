import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { SandboxRecord } from '../src/store';
import { loadConfig } from '../src/config';
import { DockerClient, DockerError } from '../src/docker';
import { StateStore } from '../src/store';

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(path.join(tmpdir(), 'hive-manager-'));
    try {
        await fn(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

const RECORD: SandboxRecord = {
    id: 'sbx01234567',
    secret: 'secret',
    hostPath: '/demo',
    createdAt: '2026-12-08T20:00:00.000Z',
    updatedAt: '2026-12-08T20:00:00.000Z',
    lastActivityAt: null,
    lastActiveConnections: null,
    diskLimitEnforced: false,
};

describe('settings', () => {
    const KEY = { SANDBOX_SERVICE_KEY: '0123456789abcdef' };

    test('have the defaults of the contract, and an empty value counts as unset', () => {
        const config = loadConfig({ ...KEY, SANDBOX_CPUS: '', SANDBOX_PROJECT_DIR: '' });
        expect(config).toMatchObject({
            port: 13600,
            gatewayPort: 13500,
            projectDir: null,
            cpus: 1,
            memoryMb: 2048,
            diskMb: 3072,
            idleTimeoutSeconds: 900,
            image: 'hive-sandbox-base',
            network: 'hive-sandbox-net',
            stateDir: '/state',
            agentEnv: {},
        });
        expect(loadConfig({ ...KEY, SANDBOX_CPUS: '0.5' }).cpus).toBe(0.5);
    });

    test('that cannot work stop the manager with a reason', () => {
        const refused = (env: Record<string, string>) => {
            expect(() => loadConfig(env)).toThrow();
        };
        refused({});
        refused({ SANDBOX_SERVICE_KEY: 'too-short' });
        refused({ ...KEY, SANDBOX_PREVIEW_BASE_URL: 'http://localhost:{port}' });
        refused({ ...KEY, SANDBOX_MANAGER_PORT: '3100' });
        refused({ ...KEY, SANDBOX_GATEWAY_PORT: '55321' });
        refused({ ...KEY, SANDBOX_GATEWAY_PORT: '13600' });
        refused({ ...KEY, SANDBOX_MAX_RUNNING: '2' });
        refused({ ...KEY, SANDBOX_CPUS: '0' });
        refused({ ...KEY, SANDBOX_IDLE_TIMEOUT_SECONDS: 'soon' });
        refused({ ...KEY, SANDBOX_CONTAINER_PREFIX: 'other-' });
    });
});

describe('state file', () => {
    test('keeps every change, also when many are made at once', async () => {
        await withDir(async (dir) => {
            const store = await StateStore.open(dir);
            await store.put(RECORD);
            await Promise.all([
                store.update(RECORD.id, { lastActiveConnections: 3 }),
                store.update(RECORD.id, { diskLimitEnforced: true }),
                store.put({ ...RECORD, id: 'sbx89abcdef' }),
            ]);
            await store.delete('sbx89abcdef');
            const again = await StateStore.open(dir);
            expect(again.list()).toEqual([
                { ...RECORD, lastActiveConnections: 3, diskLimitEnforced: true },
            ]);
        });
    });

    test('is not overwritten when it cannot be read', async () => {
        await withDir(async (dir) => {
            const file = path.join(dir, 'state.json');
            for (const text of ['{"version":1,"sand', '{"version":2,"sandboxes":[]}']) {
                await writeFile(file, text);
                const refused = await StateStore.open(dir).catch((error: unknown) => error);
                expect(String(refused)).toContain(file);
                expect(await readFile(file, 'utf8')).toBe(text);
            }
        });
    });
});

describe('Docker client', () => {
    test('speaks to the socket and tells missing things from failures', async () => {
        await withDir(async (dir) => {
            const socket = path.join(dir, 'docker.sock');
            const seen: string[] = [];
            const daemon = Bun.serve({
                unix: socket,
                async fetch(req) {
                    const url = new URL(req.url);
                    seen.push(`${req.method} ${url.pathname}${url.search}`);
                    if (url.pathname === '/containers/gone/json') {
                        return Response.json({ message: 'No such container' }, { status: 404 });
                    }
                    if (url.pathname === '/containers/one/json') {
                        return Response.json({
                            Image: 'sha256:one',
                            State: { Running: true, ExitCode: 0 },
                            Config: { Labels: { a: 'b' } },
                            NetworkSettings: {
                                Networks: { 'hive-sandbox-net': { IPAddress: '172.22.0.4' } },
                            },
                            SizeRw: 7,
                        });
                    }
                    if (url.pathname === '/containers/json') {
                        return Response.json([{ Names: ['/one'] }, { Names: ['/two'] }]);
                    }
                    if (url.pathname.endsWith('/stop')) return new Response(null, { status: 304 });
                    if (url.pathname === '/containers/create') {
                        const body = (await req.json()) as { Image: string };
                        return Response.json({ message: `no ${body.Image}` }, { status: 500 });
                    }
                    return new Response(null, { status: 204 });
                },
            });
            try {
                const docker = new DockerClient(socket);
                expect(await docker.inspect('gone')).toBeNull();
                expect(await docker.inspect('one', { size: true })).toEqual({
                    running: true,
                    exitCode: 0,
                    imageId: 'sha256:one',
                    labels: { a: 'b' },
                    address: '172.22.0.4',
                    writtenBytes: 7,
                });
                expect(seen.at(-1)).toBe('GET /containers/one/json?size=true');
                expect(await docker.running()).toEqual(new Set(['one', 'two']));
                await docker.stop('one');
                const refused = await docker
                    .create('one', { Image: 'x' } as never)
                    .catch((error: unknown) => error);
                expect(refused).toBeInstanceOf(DockerError);
                expect(refused).toMatchObject({ status: 500, message: 'no x' });
            } finally {
                await daemon.stop(true);
            }
            const silent = await new DockerClient(path.join(dir, 'nobody.sock'))
                .inspect('one')
                .catch((error: unknown) => error);
            expect(silent).toMatchObject({ status: null });
        });
    });
});
