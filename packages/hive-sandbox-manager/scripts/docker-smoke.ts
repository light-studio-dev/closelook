/**
 * Checks the manager with real Docker: create, start, idle sleep, wake, one
 * sandbox at a time, limits, and delete. Everything it makes is named
 * hive-sandbox-smoke-* and is removed at the end.
 */
import { $ } from 'bun';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type {
    CreateSandboxResponse,
    HiveSandboxSession,
    ListSandboxesResponse,
    SandboxState,
    StartSandboxResponse,
} from '@onlook/hive-sandbox-contract';

const PREFIX = 'hive-sandbox-smoke-';
const NETWORK = 'hive-sandbox-smoke';
const VOLUME = `${PREFIX}state`;
const MANAGER = `${PREFIX}manager`;
const MANAGER_PORT = '13612';
const GATEWAY_PORT = '13512';
const KEY = 'smoke-service-key-0123456789';
const IDLE_SECONDS = 5;

const packages = path.resolve(import.meta.dir, '../..');
const docker = path.resolve(packages, '../docker');
// A comma and a space, as a folder name on Windows can have them.
const project = path.join(await mkdtemp(path.join(tmpdir(), 'hive-manager-')), 'site, one');

async function call<T>(method: string, route: string, body?: object, key = KEY): Promise<T> {
    const response = await fetch(`http://127.0.0.1:${MANAGER_PORT}/v1${route}`, {
        method,
        headers: key === '' ? {} : { authorization: `Bearer ${key}` },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const answer = (await response.json()) as T;
    if (!response.ok) throw new Error(`${method} ${route}: ${JSON.stringify(answer)}`);
    return answer;
}

function check(what: string, ok: boolean, detail: unknown = ''): void {
    if (!ok) throw new Error(`FAILED ${what} ${JSON.stringify(detail)}`);
    console.log(`ok  ${what}${detail === '' ? '' : `  (${String(detail)})`}`);
}

async function until(what: string, seconds: number, done: () => Promise<boolean>): Promise<number> {
    const start = Date.now();
    while (!(await done().catch(() => false))) {
        if (Date.now() - start > seconds * 1000) throw new Error(`FAILED ${what}: too slow`);
        await Bun.sleep(100);
    }
    return Date.now() - start;
}

async function isRunning(id: string): Promise<boolean> {
    return (await $`docker inspect -f {{.State.Running}} ${PREFIX}${id}`.text()).trim() === 'true';
}

/** Not every system resolves *.localhost outside a browser, so the host name goes into a header. */
async function connect(session: HiveSandboxSession): Promise<WebSocket> {
    const url = `ws://127.0.0.1:${GATEWAY_PORT}/_agent?token=${encodeURIComponent(session.token)}`;
    const Socket = WebSocket as unknown as new (
        target: string,
        options: Bun.WebSocketOptions,
    ) => WebSocket;
    const socket = new Socket(url, { headers: { Host: new URL(session.previewUrl).host } });
    await new Promise<void>((resolve, reject) => {
        socket.addEventListener('open', () => {
            resolve();
        });
        socket.addEventListener('close', (event) => {
            reject(new Error(`the agent closed the connection: ${String(event.code)}`));
        });
    });
    return socket;
}

async function cleanUp(): Promise<void> {
    const list = await $`docker ps -aq --filter name=^/${PREFIX}`.text();
    const ids = list.split('\n').filter((id) => id !== '');
    if (ids.length > 0) await $`docker rm -f ${ids}`.quiet();
    await $`docker network rm ${NETWORK}`.nothrow().quiet();
    await $`docker volume rm ${VOLUME}`.nothrow().quiet();
}

try {
    await $`bun run bundle`.cwd(path.join(packages, 'hive-sandbox-agent')).quiet();
    await $`bun run bundle`.cwd(path.join(packages, 'hive-sandbox-manager')).quiet();
    await $`docker build -q -t hive-sandbox-base ${path.join(docker, 'hive-sandbox')}`.quiet();
    await $`docker build -q -t hive-sandbox-manager ${path.join(docker, 'hive-sandbox-manager')}`.quiet();
    await cleanUp();

    await mkdir(project);
    await writeFile(
        path.join(project, 'package.json'),
        JSON.stringify({ name: 'smoke', scripts: { dev: 'bun site.ts' } }),
    );
    await writeFile(
        path.join(project, 'site.ts'),
        "Bun.serve({ hostname: '127.0.0.1', port: 3000, fetch: () => new Response('smoke site') });",
    );
    await $`docker network create ${NETWORK}`.quiet();
    const env = {
        SANDBOX_SERVICE_KEY: KEY,
        SANDBOX_PROJECT_DIR: project,
        SANDBOX_PROJECT_MOUNT: '/project',
        SANDBOX_CONTAINER_PREFIX: PREFIX,
        SANDBOX_NETWORK: NETWORK,
        SANDBOX_MANAGER_PORT: MANAGER_PORT,
        SANDBOX_GATEWAY_PORT: GATEWAY_PORT,
        SANDBOX_MANAGER_INTERNAL_URL: `http://${MANAGER}:${MANAGER_PORT}`,
        SANDBOX_IDLE_TIMEOUT_SECONDS: String(IDLE_SECONDS),
    };
    const options = [
        ...['--name', MANAGER, '--network', NETWORK],
        ...['-p', `127.0.0.1:${MANAGER_PORT}:${MANAGER_PORT}`],
        ...['-v', '/var/run/docker.sock:/var/run/docker.sock'],
        ...['-v', `${VOLUME}:/state`],
        ...['-v', `${project}:/project:ro`],
        ...Object.entries(env).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
    ];
    await $`docker run -d ${options} hive-sandbox-manager`.quiet();
    await until('the manager answers', 15, () => call('GET', '/health').then(() => true));

    for (const key of ['', 'wrong-key-0123456789']) {
        const refused = await call('GET', '/sandboxes', undefined, key).catch(String);
        check(
            `refused ${key === '' ? 'without a' : 'with a wrong'} key`,
            String(refused).includes('unauthorized'),
        );
    }

    const first = await call<CreateSandboxResponse>('POST', '/sandboxes', { title: 'first' });
    const opened = await call<StartSandboxResponse>('POST', `/sandboxes/${first.id}/start`, {});
    const socket = await connect(opened.session);
    check('the agent accepts the token of the manager', true);
    const previewHost = new URL(first.previewUrl).host;
    const siteMs = await until('the site answers', 30, async () => {
        const page = await fetch(`http://127.0.0.1:${GATEWAY_PORT}/`, {
            headers: { host: previewHost },
        });
        return (await page.text()) === 'smoke site';
    });
    check('the preview shows the site', true, `${String(siteMs)} ms`);

    const [inspected] = (await $`docker inspect ${first.containerName}`.json()) as [
        {
            Config: { User: string; Env: string[] };
            HostConfig: { NanoCpus: number; Memory: number; PortBindings: object };
            Mounts: { Destination: string }[];
        },
    ];
    const { Config, HostConfig, Mounts } = inspected;
    check('1 CPU and 2 GB', HostConfig.NanoCpus === 1e9 && HostConfig.Memory === 2 ** 31);
    check('not root', Config.User === 'sandbox');
    check(
        'only the project folder is mounted, no docker.sock',
        Mounts.map((mount) => mount.Destination).join() === '/workspace',
    );
    check('no service key in the sandbox', !Config.Env.join().includes(KEY));
    check(
        'published on 127.0.0.1 only',
        JSON.stringify(HostConfig.PortBindings).includes('"HostIp":"127.0.0.1"'),
    );

    await until('the state is running', 15, async () => {
        const state = await call<SandboxState>('GET', `/sandboxes/${first.id}`);
        return state.dev.state === 'running' && state.lastActiveConnections === 1;
    });
    const { limits } = await call<SandboxState>('GET', `/sandboxes/${first.id}`);
    check(
        'disk limit, or the used space',
        limits.diskLimitEnforced || limits.diskUsedMb !== undefined,
        JSON.stringify(limits),
    );

    await Bun.sleep((IDLE_SECONDS + 3) * 1000);
    check('stays awake while somebody is connected', await isRunning(first.id));
    socket.close();
    const sleepMs = await until(
        'idle sleep',
        IDLE_SECONDS + 8,
        async () => !(await isRunning(first.id)),
    );
    check('sleeps after the time without connections', true, `${String(sleepMs)} ms`);

    // It takes the address that the sandbox had, so the sandbox comes back with another one.
    const neighbour = `${PREFIX}neighbour`;
    await $`docker run -d --name ${neighbour} --network ${NETWORK} --entrypoint sleep hive-sandbox-base 600`.quiet();
    const wakeStart = Date.now();
    await call('POST', `/sandboxes/${first.id}/start`, {});
    const wakeMs = Date.now() - wakeStart;
    check('wakes in less than 15 s', wakeMs < 15_000, `${String(wakeMs)} ms`);

    const second = await call<CreateSandboxResponse>('POST', '/sandboxes', { title: 'second' });
    check('a new sandbox stops the first', !(await isRunning(first.id)));
    const back = await call<StartSandboxResponse>('POST', `/sandboxes/${first.id}/start`, {});
    check('and the other way round', back.sleptSandboxId === second.id);
    check('only one runs', (await isRunning(first.id)) && !(await isRunning(second.id)));

    await $`docker restart -t 5 ${MANAGER}`.quiet();
    await until('the manager is back', 15, () => call('GET', '/health').then(() => true));
    const { sandboxes } = await call<ListSandboxesResponse>('GET', '/sandboxes');
    check('knows both sandboxes after a restart', sandboxes.length === 2);

    for (const { id } of sandboxes) await call('DELETE', `/sandboxes/${id}`);
    const left = await $`docker ps -aq --filter name=^/${PREFIX}sbx`.text();
    check('deleted containers are gone', left.trim() === '');
    check(
        'the project folder is untouched',
        (await readFile(path.join(project, 'site.ts'), 'utf8')).includes('smoke site'),
    );
    console.log('hive-sandbox manager smoke passed');
} catch (error) {
    console.error(await $`docker logs --tail 30 ${MANAGER}`.nothrow().quiet().text());
    throw error;
} finally {
    await cleanUp();
    await rm(path.dirname(project), { recursive: true, force: true });
}
