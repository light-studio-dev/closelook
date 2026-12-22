import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { DevTaskState } from '@onlook/hive-sandbox-contract';
import { verifySessionToken } from '@onlook/hive-sandbox-agent/session';

import type { ManagerConfig } from '../src/config';
import type { ContainerInfo, ContainerSpec, Docker } from '../src/docker';
import { loadConfig } from '../src/config';
import { DockerError } from '../src/docker';
import { SandboxManager } from '../src/manager';
import { StateStore } from '../src/store';

export const SERVICE_KEY = 'test-service-key-0123';
export const PROJECT_DIR = 'C:\\DITT\\demo, new';

interface FakeContainer {
    /** Another one after every start. */
    address: string;
    spec: ContainerSpec;
    imageId: string;
    running: boolean;
}

/** Remembers containers like the daemon does and refuses what the daemon refuses. */
export class FakeDocker implements Docker {
    readonly containers = new Map<string, FakeContainer>();
    readonly calls: string[] = [];
    image: string | null = 'sha256:one';
    diskLimit = false;
    /** The container stops by itself right after its start. */
    crash = false;
    refuseCreate: string | null = null;
    onStart: (name: string) => void | Promise<void> = () => undefined;

    imageId(): Promise<string | null> {
        return Promise.resolve(this.image);
    }

    running(): Promise<Set<string>> {
        const names = [...this.containers].filter(([, container]) => container.running);
        return Promise.resolve(new Set(names.map(([name]) => name)));
    }

    inspect(name: string, options: { size?: boolean } = {}): Promise<ContainerInfo | null> {
        const container = this.containers.get(name);
        if (container === undefined) return Promise.resolve(null);
        return Promise.resolve({
            running: container.running,
            exitCode: container.running ? 0 : 1,
            imageId: container.imageId,
            labels: container.spec.Labels,
            address: container.running ? container.address : null,
            ...(options.size ? { writtenBytes: 5_000_000 } : {}),
        });
    }

    async create(name: string, spec: ContainerSpec): Promise<void> {
        this.calls.push(`create ${name}`);
        await Bun.sleep(1);
        if (this.refuseCreate !== null) throw new DockerError(400, this.refuseCreate);
        if (spec.HostConfig.StorageOpt !== undefined && !this.diskLimit) {
            throw new DockerError(500, '--storage-opt is supported only for overlay over xfs');
        }
        if (this.containers.has(name)) throw new DockerError(409, `name ${name} is in use`);
        this.containers.set(name, {
            spec,
            address: '',
            imageId: this.image ?? '',
            running: false,
        });
    }

    async start(name: string): Promise<void> {
        this.calls.push(`start ${name}`);
        await Bun.sleep(1);
        const container = this.containers.get(name);
        if (container === undefined) throw new DockerError(404, 'No such container');
        if ((await this.running()).size > 0) {
            throw new DockerError(
                500,
                'Bind for 127.0.0.1:13500 failed: port is already allocated',
            );
        }
        container.running = !this.crash;
        container.address = `172.22.0.${String(this.calls.length)}`;
        await this.onStart(name);
    }

    async stop(name: string): Promise<void> {
        this.calls.push(`stop ${name}`);
        await Bun.sleep(1);
        const container = this.containers.get(name);
        if (container !== undefined) container.running = false;
    }

    remove(name: string): Promise<void> {
        this.calls.push(`remove ${name}`);
        this.containers.delete(name);
        return Promise.resolve();
    }

    env(name: string): Map<string, string> {
        const pairs = this.containers.get(name)?.spec.Env ?? [];
        return new Map(
            pairs.map((pair) => [
                pair.slice(0, pair.indexOf('=')),
                pair.slice(pair.indexOf('=') + 1),
            ]),
        );
    }
}

export interface Bench {
    manager: SandboxManager;
    docker: FakeDocker;
    config: ManagerConfig;
    stateDir: string;
    /** What the agent in every running container answers. */
    dev: { state: DevTaskState };
    /** The addresses at which the manager asked an agent. */
    asked: string[];
    /** Moves the clock of the manager. */
    advance: (seconds: number) => void;
    /** A second manager on the same state, as after a restart. */
    restart: (env?: Record<string, string>) => Promise<SandboxManager>;
}

export async function withManager(
    fn: (bench: Bench) => Promise<void>,
    env: Record<string, string> = {},
): Promise<void> {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'hive-manager-'));
    const docker = new FakeDocker();
    const dev: { state: DevTaskState } = { state: 'starting' };
    let shift = 0;
    const now = () => new Date(Date.now() + shift);
    const asked: string[] = [];

    // One agent for all containers. Like the real one it checks host and token.
    const agent = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(req) {
            const id = (req.headers.get('host') ?? '').split('.')[0] ?? '';
            const name = `hive-sandbox-${id}`;
            if (!(await docker.running()).has(name)) return new Response('', { status: 502 });
            const token = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '');
            const check = verifySessionToken(token, {
                secret: docker.env(name).get('SANDBOX_SESSION_SECRET') ?? '',
                sandboxId: id,
                nowSeconds: Math.floor(now().getTime() / 1000),
                skewSeconds: 30,
            });
            if (!check.ok) return new Response('', { status: 426 });
            return Response.json({ dev: { taskId: 'dev', state: dev.state, port: 3000 } });
        },
    });

    const open = async (more: Record<string, string> = {}) => {
        const config = loadConfig({
            SANDBOX_SERVICE_KEY: SERVICE_KEY,
            SANDBOX_PROJECT_DIR: PROJECT_DIR,
            SANDBOX_STATE_DIR: stateDir,
            ...env,
            ...more,
        });
        const manager = new SandboxManager({
            config,
            docker,
            store: await StateStore.open(stateDir),
            now,
            agentOrigin: (address) => {
                asked.push(address);
                return agent.url.origin;
            },
            startTimeoutMs: 1000,
            log: () => undefined,
        });
        return { config, manager };
    };

    try {
        const { config, manager } = await open();
        await fn({
            manager,
            docker,
            config,
            stateDir,
            dev,
            asked,
            advance: (seconds) => {
                shift += seconds * 1000;
            },
            restart: async (more) => (await open(more)).manager,
        });
    } finally {
        await agent.stop(true);
        await rm(stateDir, { recursive: true, force: true });
    }
}

export async function failure(
    work: Promise<unknown>,
): Promise<{ status: number; reason?: string }> {
    try {
        await work;
    } catch (error) {
        if (error instanceof Error && 'status' in error && 'reason' in error) {
            return { status: Number(error.status), reason: String(error.reason) };
        }
        throw error;
    }
    throw new Error('expected a failure');
}
