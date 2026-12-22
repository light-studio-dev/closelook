import { describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { verifySessionToken } from '@onlook/hive-sandbox-agent/session';

import { failure, PROJECT_DIR, withManager } from './helpers';

const name = (id: string) => `hive-sandbox-${id}`;

describe('create', () => {
    test('starts a limited container with the project folder and its own secret', async () => {
        await withManager(
            async ({ manager, docker }) => {
                const created = await manager.create({ title: 'Demo', templateId: 'demo-next' });
                expect(created).toMatchObject({
                    title: 'Demo',
                    templateId: 'demo-next',
                    hostPath: PROJECT_DIR,
                    containerName: name(created.id),
                    previewUrl: `http://${created.id}.sbx.localhost:13500`,
                    agentUrl: `ws://${created.id}.sbx.localhost:13500/_agent`,
                });
                expect(created.id).toMatch(/^sbx[0-9a-f]{8}$/);

                const container = docker.containers.get(name(created.id));
                expect(container?.running).toBe(true);
                expect(container?.spec.HostConfig).toMatchObject({
                    NanoCpus: 1_000_000_000,
                    Memory: 2048 * 1024 * 1024,
                    MemorySwap: 2048 * 1024 * 1024,
                    SecurityOpt: ['no-new-privileges:true'],
                    Init: false,
                    NetworkMode: 'hive-sandbox-net',
                    Mounts: [{ Type: 'bind', Source: PROJECT_DIR, Target: '/workspace' }],
                    PortBindings: { '13500/tcp': [{ HostIp: '127.0.0.1', HostPort: '13500' }] },
                });
                const env = docker.env(name(created.id));
                expect(env.get('SANDBOX_ID')).toBe(created.id);
                expect(env.get('SANDBOX_PREVIEW_HOST')).toBe(`${created.id}.sbx.localhost`);
                expect(Buffer.from(env.get('SANDBOX_SESSION_SECRET') ?? '', 'base64').length).toBe(
                    32,
                );
                expect(env.get('SANDBOX_DEV_COMMAND')).toBe('bun run dev:site');
                expect(env.has('SANDBOX_SERVICE_KEY')).toBe(false);
            },
            { SANDBOX_DEV_COMMAND: 'bun run dev:site' },
        );
    });

    test('puts a running sandbox to sleep first', async () => {
        await withManager(async ({ manager, docker }) => {
            const first = await manager.create({});
            const second = await manager.create({});
            expect([...(await docker.running())]).toEqual([name(second.id)]);
            expect((await manager.state(first.id)).status).toBe('sleeping');
        });
    });

    test('goes on without a disk limit when Docker refuses it, and shows the used space', async () => {
        await withManager(async ({ manager, docker }) => {
            const { id } = await manager.create({});
            expect((await manager.state(id)).limits).toEqual({
                cpus: 1,
                memoryMb: 2048,
                diskMb: 3072,
                diskLimitEnforced: false,
                diskUsedMb: 5,
            });
            docker.calls.length = 0;
            const second = await manager.create({});
            expect(docker.calls.filter((call) => call.startsWith('create'))).toEqual([
                `create ${name(second.id)}`,
            ]);
        });
        await withManager(async ({ manager, docker }) => {
            docker.diskLimit = true;
            const { id } = await manager.create({});
            expect(docker.containers.get(name(id))?.spec.HostConfig.StorageOpt).toEqual({
                size: '3072M',
            });
            const { limits } = await manager.state(id);
            expect(limits.diskLimitEnforced).toBe(true);
            expect(limits.diskUsedMb).toBeUndefined();
        });
    });

    test('accepts only the configured folder', async () => {
        await withManager(async ({ manager }) => {
            expect(await failure(manager.create({ hostPath: 'C:\\Windows' }))).toEqual({
                status: 400,
                reason: 'host_path_not_allowed',
            });
            // The same folder, written the way Node or a browser would write it.
            const created = await manager.create({ hostPath: 'c:/DITT/demo, new/' });
            expect(created.hostPath).toBe(PROJECT_DIR);
        });
        await withManager(
            async ({ manager }) => {
                expect(await failure(manager.create({}))).toEqual({
                    status: 400,
                    reason: 'project_dir_unset',
                });
            },
            { SANDBOX_PROJECT_DIR: '' },
        );
    });

    test('says when the project folder is not there', async () => {
        await withManager(async ({ manager, docker, stateDir, restart }) => {
            const missing = { status: 400, reason: 'host_path_missing' };
            docker.refuseCreate = 'invalid mount config: bind source path does not exist: /demo';
            expect(await failure(manager.create({}))).toEqual(missing);
            docker.refuseCreate = null;

            // Docker Desktop creates a missing folder without a word.
            const mount = path.join(stateDir, 'project');
            await mkdir(mount);
            const checking = await restart({ SANDBOX_PROJECT_MOUNT: mount });
            expect(await failure(checking.create({}))).toEqual(missing);
            await writeFile(path.join(mount, 'package.json'), '{}');
            const first = await checking.create({});
            const second = await checking.create({});
            await rm(path.join(mount, 'package.json'));
            expect(await failure(checking.start(first.id))).toEqual(missing);
            // The one that runs is not disturbed by that.
            expect((await checking.start(second.id)).status).toBe('running');
        });
    });

    test('leaves nothing behind when the container does not start', async () => {
        await withManager(async ({ manager, docker }) => {
            docker.image = null;
            expect(await failure(manager.create({}))).toEqual({
                status: 503,
                reason: 'start_failed',
            });
            expect(docker.containers.size).toBe(0);
            expect(await manager.list()).toEqual({ sandboxes: [] });
        });
    });
});

describe('start', () => {
    test('issues a token that the agent of this sandbox accepts', async () => {
        await withManager(async ({ manager, docker, dev }) => {
            const { id } = await manager.create({});
            dev.state = 'running';
            const started = await manager.start(id, 'user_abc');
            expect(started.status).toBe('running');
            expect(started.dev).toEqual({ taskId: 'dev', state: 'running', port: 3000 });
            expect(started.sleptSandboxId).toBeUndefined();
            expect(started.session).toMatchObject({
                provider: 'hive_sandbox',
                sandboxId: id,
                previewUrl: `http://${id}.sbx.localhost:13500`,
                agentUrl: `ws://${id}.sbx.localhost:13500/_agent`,
                sessionLabel: 'user_abc',
            });
            const check = verifySessionToken(started.session.token, {
                secret: docker.env(name(id)).get('SANDBOX_SESSION_SECRET') ?? '',
                sandboxId: id,
                nowSeconds: Math.floor(Date.now() / 1000),
                skewSeconds: 0,
            });
            if (!check.ok) throw new Error(check.message);
            expect(check.payload.sub).toBe('user_abc');
            expect(check.payload.exp - check.payload.iat).toBe(3600);
            expect(Date.parse(started.session.tokenExpiresAt)).toBe(check.payload.exp * 1000);
        });
    });

    test('wakes the same container and does not touch a running one', async () => {
        await withManager(async ({ manager, docker }) => {
            const { id } = await manager.create({});
            expect(await manager.sleep(id)).toEqual({ id, status: 'sleeping' });
            expect(await manager.sleep(id)).toEqual({ id, status: 'sleeping' });
            docker.calls.length = 0;
            await manager.start(id);
            await manager.start(id);
            expect(docker.calls).toEqual([`start ${name(id)}`]);
        });
    });

    test('asks the agent at the address that the container has now', async () => {
        await withManager(async ({ manager, docker, asked }) => {
            const { id } = await manager.create({});
            const before = docker.containers.get(name(id))?.address ?? '';
            await manager.sleep(id);
            asked.length = 0;
            await manager.start(id);
            const address = docker.containers.get(name(id))?.address ?? '';
            expect(address).not.toBe(before);
            expect(new Set(asked)).toEqual(new Set([address]));
        });
    });

    test('puts the other sandbox to sleep, also when both are started at once', async () => {
        await withManager(async ({ manager, docker }) => {
            const first = await manager.create({});
            const second = await manager.create({});
            expect((await manager.start(first.id)).sleptSandboxId).toBe(second.id);
            await Promise.all([manager.start(second.id), manager.start(first.id)]);
            expect([...(await docker.running())]).toEqual([name(first.id)]);
        });
    });

    test('makes a new container when the image or a setting changed, or it is gone', async () => {
        await withManager(async ({ manager, docker, restart }) => {
            const { id } = await manager.create({});
            const secret = docker.env(name(id)).get('SANDBOX_SESSION_SECRET');
            const recreated = async (by = manager) => {
                await by.sleep(id);
                docker.calls.length = 0;
                await by.start(id);
                return docker.calls.includes(`create ${name(id)}`);
            };
            expect(await recreated()).toBe(false);
            docker.image = 'sha256:two';
            expect(await recreated()).toBe(true);
            expect(await recreated()).toBe(false);
            const changed = await restart({ SANDBOX_MEMORY_MB: '3072' });
            expect(await recreated(changed)).toBe(true);
            docker.containers.clear();
            expect(await recreated(changed)).toBe(true);
            expect(docker.env(name(id)).get('SANDBOX_SESSION_SECRET')).toBe(secret);
        });
    });

    test('replaces a running container when a setting changed', async () => {
        await withManager(async ({ manager, docker, restart }) => {
            const { id } = await manager.create({});
            const changed = await restart({ SANDBOX_GATEWAY_PORT: '13501' });
            const started = await changed.start(id);
            expect(started.session.previewUrl).toBe(`http://${id}.sbx.localhost:13501`);
            const container = docker.containers.get(name(id));
            expect(container?.running).toBe(true);
            expect(Object.keys(container?.spec.HostConfig.PortBindings ?? {})).toEqual([
                '13501/tcp',
            ]);
        });
    });

    test('wakes a container whose image is not there under its name any more', async () => {
        await withManager(async ({ manager, docker }) => {
            const { id } = await manager.create({});
            await manager.sleep(id);
            docker.image = null;
            expect((await manager.start(id)).status).toBe('running');
        });
    });

    test('reports a container that ends at once, and a later start recovers', async () => {
        await withManager(async ({ manager, docker }) => {
            const { id } = await manager.create({});
            await manager.sleep(id);
            docker.crash = true;
            expect(await failure(manager.start(id))).toEqual({
                status: 503,
                reason: 'start_failed',
            });
            expect((await manager.state(id)).status).toBe('error');
            docker.crash = false;
            await manager.start(id);
            expect((await manager.state(id)).status).toBe('running');
        });
    });
});

describe('state', () => {
    test('follows the container and the dev task', async () => {
        await withManager(async ({ manager, docker, dev }) => {
            const { id } = await manager.create({ title: 'Demo' });
            const state = async () => {
                const { status, dev: task } = await manager.state(id);
                return `${status}, site ${task.state}`;
            };
            expect(await state()).toBe('running, site starting');
            dev.state = 'error';
            expect(await state()).toBe('running, site error');
            // Stopped by hand or by a restart of the laptop.
            await docker.stop(name(id));
            expect(await state()).toBe('sleeping, site stopped');
            const { sandboxes } = await manager.list();
            expect(sandboxes.map((item) => [item.id, item.title, item.status])).toEqual([
                [id, 'Demo', 'sleeping'],
            ]);
        });
    });

    test('survives a restart of the manager', async () => {
        await withManager(async ({ manager, restart }) => {
            const { id } = await manager.create({ title: 'Demo', tags: ['demo'] });
            const before = await manager.state(id);
            const again = await restart();
            expect(await again.state(id)).toEqual(before);
            expect((await again.start(id)).status).toBe('running');
        });
    });

    test('delete removes the container and the record', async () => {
        await withManager(async ({ manager, docker }) => {
            const { id } = await manager.create({});
            expect(await manager.remove(id)).toEqual({
                id,
                status: 'deleted',
                hostPathPreserved: true,
            });
            expect(docker.containers.size).toBe(0);
            const gone = { status: 404, reason: 'sandbox_not_found' };
            expect(await failure(manager.state(id))).toEqual(gone);
            expect(await failure(manager.start(id))).toEqual(gone);
            expect(await failure(manager.remove(id))).toEqual(gone);
        });
    });
});

describe('idle sleep', () => {
    test('comes only after the time without connections', async () => {
        await withManager(async ({ manager, docker, advance }) => {
            const { id } = await manager.create({});
            const awake = async () => (await docker.running()).size === 1;
            const report = (activeConnections: number) =>
                manager.report(id, new Date().toISOString(), activeConnections);

            // Nobody has reported yet, then somebody is connected.
            advance(3600);
            await manager.sleepIdle();
            expect(await awake()).toBe(true);
            await report(1);
            await manager.sleepIdle();
            expect(await awake()).toBe(true);
        });
        await withManager(async ({ manager, docker, advance }) => {
            const { id } = await manager.create({});
            const answer = await manager.report(id, new Date().toISOString(), 0);
            expect(answer).toMatchObject({ id, lastActiveConnections: 0, status: 'running' });
            advance(890);
            await manager.sleepIdle();
            expect((await docker.running()).size).toBe(1);
            advance(20);
            await manager.sleepIdle();
            expect((await docker.running()).size).toBe(0);
            expect((await manager.state(id)).status).toBe('sleeping');
        });
    });

    test('a start gives the browser the full time again', async () => {
        await withManager(async ({ manager, docker, advance }) => {
            const { id } = await manager.create({});
            await manager.report(id, new Date().toISOString(), 0);
            advance(890);
            await manager.start(id);
            advance(890);
            await manager.sleepIdle();
            expect((await docker.running()).size).toBe(1);
            // Nobody connected after the start, so the sandbox must not stay up forever.
            advance(20);
            await manager.sleepIdle();
            expect((await docker.running()).size).toBe(0);
        });
    });

    test('a restarted manager does not trust an old zero right away', async () => {
        await withManager(async ({ manager, docker, advance, restart }) => {
            const { id } = await manager.create({});
            await manager.report(id, new Date().toISOString(), 0);
            // The editor may have come back while the manager was away.
            advance(1000);
            const again = await restart();
            await again.sleepIdle();
            expect((await docker.running()).size).toBe(1);
            advance(910);
            await again.sleepIdle();
            expect((await docker.running()).size).toBe(0);
        });
    });

    test('keeps the first report of the agent, which comes before the start is over', async () => {
        await withManager(async ({ manager, docker, advance }) => {
            const { id } = await manager.create({});
            await manager.report(id, new Date().toISOString(), 1);
            await manager.sleep(id);
            docker.onStart = async () => {
                await manager.report(id, new Date().toISOString(), 0);
            };
            await manager.start(id);
            expect((await manager.state(id)).lastActiveConnections).toBe(0);
            advance(910);
            await manager.sleepIdle();
            expect((await docker.running()).size).toBe(0);
        });
    });
});
