import { createHash, randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';

import type {
    ActivityReportResponse,
    AgentStatusResponse,
    CreateSandboxRequest,
    CreateSandboxResponse,
    DeleteSandboxResponse,
    HiveSandboxSession,
    ListSandboxesResponse,
    SandboxDevState,
    SandboxState,
    SleepSandboxResponse,
    StartSandboxResponse,
} from '@onlook/hive-sandbox-contract';
import { signSessionToken } from '@onlook/hive-sandbox-agent/session';
import {
    buildAgentUrl,
    buildPreviewUrl,
    containerName,
    HIVE_SANDBOX_DEFAULTS as DEFAULTS,
    HIVE_SANDBOX_ENV as ENV,
    MANAGER_ERROR_CODE,
    previewHostname,
    MANAGER_ERROR_REASON as REASON,
} from '@onlook/hive-sandbox-contract';

import type { ManagerConfig } from './config';
import type { ContainerInfo, ContainerSpec, Docker } from './docker';
import type { SandboxRecord, StateStore } from './store';
import { DockerError } from './docker';
import { badRequest, ManagerError, messageOf, unavailable } from './errors';

export interface SandboxManagerOptions {
    config: ManagerConfig;
    docker: Docker;
    store: StateStore;
    now?: () => Date;
    /** The gateway of a sandbox, by the address of its container. */
    agentOrigin?: (address: string) => string;
    startTimeoutMs?: number;
    log?: (message: string) => void;
}

/** Tells whether a container was made with the current settings. */
const CONFIG_LABEL = 'hive-sandbox.config';
const START_TIMEOUT_MS = 30_000;
const AGENT_TIMEOUT_MS = 2_000;

/**
 * Keeps at most one sandbox running. The containers are the truth about what
 * runs. The records hold what Docker does not know: secrets, folders, activity.
 */
export class SandboxManager {
    private readonly config: ManagerConfig;
    private readonly docker: Docker;
    private readonly store: StateStore;
    private readonly now: () => Date;
    private readonly agentOrigin: (address: string) => string;
    private readonly startTimeoutMs: number;
    private readonly log: (message: string) => void;
    private readonly startedAt: number;
    private readonly failed = new Set<string>();
    private diskLimitRefused = false;
    private lock: Promise<unknown> = Promise.resolve();
    private idleTimer: ReturnType<typeof setInterval> | null = null;

    constructor(options: SandboxManagerOptions) {
        this.config = options.config;
        this.docker = options.docker;
        this.store = options.store;
        this.now = options.now ?? (() => new Date());
        this.startedAt = this.now().getTime();
        this.agentOrigin =
            options.agentOrigin ??
            ((address) => `http://${address}:${String(this.config.gatewayPort)}`);
        this.startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
        this.log =
            options.log ??
            ((message) => {
                console.log(`hive-sandbox-manager: ${message}`);
            });
    }

    async create(request: CreateSandboxRequest): Promise<CreateSandboxResponse> {
        const hostPath = this.projectFolder(request.hostPath);
        await this.checkFolder(hostPath);
        return this.exclusive(async () => {
            const now = this.now().toISOString();
            const { title, templateId, tags } = request;
            const record: SandboxRecord = {
                id: this.newId(),
                secret: randomBytes(32).toString('base64'),
                hostPath,
                ...(title === undefined ? {} : { title }),
                ...(templateId === undefined ? {} : { templateId }),
                ...(tags === undefined ? {} : { tags }),
                createdAt: now,
                updatedAt: now,
                lastActivityAt: null,
                lastActiveConnections: null,
                diskLimitEnforced: true,
            };
            const { id } = record;
            await this.sleepOthers(id);
            await this.store.put(record);
            try {
                await this.startContainer(record, null);
            } catch (error) {
                await this.docker.remove(this.name(id)).catch(() => undefined);
                await this.store.delete(id);
                throw startFailure(error);
            }
            this.log(`created ${id}`);
            const container = await this.docker.inspect(this.name(id));
            const dev = await this.agentStatus(record, container);
            return {
                id,
                status: dev === null ? 'starting' : 'running',
                ...(title === undefined ? {} : { title }),
                ...(templateId === undefined ? {} : { templateId }),
                hostPath,
                containerName: this.name(id),
                ...this.urls(id),
                createdAt: now,
            };
        });
    }

    async list(): Promise<ListSandboxesResponse> {
        const sandboxes = this.store.list().map((record) => this.describe(record));
        return { sandboxes: await Promise.all(sandboxes) };
    }

    async state(id: string): Promise<SandboxState> {
        return this.describe(this.record(id), { size: true });
    }

    /** Answers when the gateway accepts connections. The site itself may still be starting. */
    async start(id: string, sessionLabel?: string): Promise<StartSandboxResponse> {
        this.record(id);
        return this.exclusive(async () => {
            const record = this.record(id);
            const container = await this.docker.inspect(this.name(id));
            const ready = container?.running === true && (await this.isCurrent(record, container));
            if (!ready) await this.checkFolder(record.hostPath);
            const slept = await this.sleepOthers(id);
            const began = Date.now();
            let dev: SandboxDevState;
            try {
                if (ready) {
                    // The count stays: when it is zero, the agent will not report it again.
                    await this.touch(id, { lastActivityAt: this.now().toISOString() });
                } else {
                    // Before the start, because the agent reports its zero connections at once.
                    await this.touch(id, {
                        lastActivityAt: this.now().toISOString(),
                        lastActiveConnections: null,
                    });
                    await this.startContainer(record, container);
                }
                dev = await this.waitForAgent(id);
            } catch (error) {
                this.failed.add(id);
                throw startFailure(error);
            }
            this.failed.delete(id);
            if (!ready) this.log(`started ${id} in ${String(Date.now() - began)} ms`);
            return {
                status: 'running',
                dev,
                ...(slept === undefined ? {} : { sleptSandboxId: slept }),
                session: this.session(this.record(id), sessionLabel),
            };
        });
    }

    async sleep(id: string): Promise<SleepSandboxResponse> {
        this.record(id);
        return this.exclusive(async () => {
            this.record(id);
            await this.stopContainer(id, 'asked to');
            this.failed.delete(id);
            return { id, status: 'sleeping' };
        });
    }

    async remove(id: string): Promise<DeleteSandboxResponse> {
        this.record(id);
        return this.exclusive(async () => {
            this.record(id);
            await this.docker.remove(this.name(id));
            await this.store.delete(id);
            this.failed.delete(id);
            this.log(`deleted ${id}, its project folder stays`);
            return { id, status: 'deleted', hostPathPreserved: true };
        });
    }

    /** Not behind the lock: the agent already reports while its sandbox is being started. */
    async report(
        id: string,
        at: string,
        activeConnections: number,
    ): Promise<ActivityReportResponse> {
        this.record(id);
        await this.touch(id, { lastActivityAt: at, lastActiveConnections: activeConnections });
        const container = await this.docker.inspect(this.name(id));
        return {
            id,
            lastActivityAt: at,
            lastActiveConnections: activeConnections,
            status: container?.running ? 'running' : 'sleeping',
        };
    }

    /** The key for the activity signature of this sandbox. */
    secret(id: string): string {
        return this.record(id).secret;
    }

    startIdleTimer(): void {
        const every = Math.min(30_000, (this.config.idleTimeoutSeconds * 1000) / 4);
        this.idleTimer = setInterval(() => {
            this.sleepIdle().catch((error: unknown) => {
                this.log(`idle check failed: ${messageOf(error)}`);
            });
        }, every);
    }

    async close(): Promise<void> {
        if (this.idleTimer !== null) clearInterval(this.idleTimer);
        await this.exclusive(() => Promise.resolve());
    }

    async sleepIdle(): Promise<void> {
        if (!this.store.list().some((record) => this.isIdle(record))) return;
        await this.exclusive(async () => {
            const running = await this.docker.running();
            for (const { id } of this.store.list()) {
                if (!running.has(this.name(id)) || !this.isIdle(this.record(id))) continue;
                await this.stopContainer(id, 'nobody is connected');
            }
        });
    }

    private isIdle(record: SandboxRecord): boolean {
        if (record.lastActiveConnections !== 0 || record.lastActivityAt === null) return false;
        // Somebody may have connected while no manager was there to hear about it.
        const since = Math.max(Date.parse(record.lastActivityAt), this.startedAt);
        return this.now().getTime() - since > this.config.idleTimeoutSeconds * 1000;
    }

    /** One change at a time. Otherwise two starts could both see the gateway port free. */
    private exclusive<T>(work: () => Promise<T>): Promise<T> {
        const result = this.lock.then(work, work);
        this.lock = result.catch(() => undefined);
        return result;
    }

    private record(id: string): SandboxRecord {
        const record = this.store.get(id);
        if (record === undefined) {
            throw new ManagerError(
                MANAGER_ERROR_CODE.notFound,
                REASON.sandboxNotFound,
                `There is no sandbox ${id}`,
            );
        }
        return record;
    }

    private touch(id: string, changes: Partial<SandboxRecord>): Promise<void> {
        return this.store.update(id, { ...changes, updatedAt: this.now().toISOString() });
    }

    private newId(): string {
        for (;;) {
            const id = `sbx${randomBytes(4).toString('hex')}`;
            if (this.store.get(id) === undefined) return id;
        }
    }

    private name(id: string): string {
        return containerName(id, this.config.containerPrefix);
    }

    private urls(id: string): { previewUrl: string; agentUrl: string } {
        const previewUrl = buildPreviewUrl(id, {
            template: this.config.previewBaseUrl,
            port: this.config.gatewayPort,
        });
        return { previewUrl, agentUrl: buildAgentUrl(previewUrl) };
    }

    private projectFolder(requested: string | undefined): string {
        const { projectDir } = this.config;
        if (projectDir === null) {
            throw badRequest(REASON.projectDirUnset, `${ENV.projectDir} is not set`);
        }
        if (requested !== undefined && !samePath(requested, projectDir)) {
            throw badRequest(
                REASON.hostPathNotAllowed,
                `hostPath must be the folder in ${ENV.projectDir}`,
            );
        }
        return projectDir;
    }

    /** Docker Desktop on Windows creates a missing folder, and then the site is empty. */
    private async checkFolder(hostPath: string): Promise<void> {
        const { projectDir, projectMount } = this.config;
        if (projectMount === null || hostPath !== projectDir) return;
        if (await isFile(path.join(projectMount, 'package.json'))) return;
        throw badRequest(REASON.hostPathMissing, `There is no package.json in ${hostPath}`);
    }

    /** Returns the sandbox that had to stop, if one was running. */
    private async sleepOthers(id: string): Promise<string | undefined> {
        const running = await this.docker.running();
        let slept: string | undefined;
        for (const other of this.store.list()) {
            if (other.id === id || !running.has(this.name(other.id))) continue;
            await this.stopContainer(other.id, `${id} is starting`);
            slept = other.id;
        }
        return slept;
    }

    private async stopContainer(id: string, why: string): Promise<void> {
        await this.docker.stop(this.name(id));
        await this.touch(id, {});
        this.log(`${id} sleeps, ${why}`);
    }

    private async startContainer(
        record: SandboxRecord,
        existing: ContainerInfo | null,
    ): Promise<void> {
        const name = this.name(record.id);
        if (existing === null || !(await this.isCurrent(record, existing))) {
            if ((await this.docker.imageId(this.config.image)) === null) {
                throw unavailable(
                    REASON.startFailed,
                    `The image ${this.config.image} is missing. Build it first`,
                );
            }
            // Nothing is lost: the project is on the host, and the rest can be downloaded again.
            if (existing !== null) await this.docker.remove(name);
            await this.createContainer(record.id, name, this.containerSpec(record));
        }
        await this.docker.start(name);
    }

    /** False when a setting or the image changed since the container was made. */
    private async isCurrent(record: SandboxRecord, container: ContainerInfo): Promise<boolean> {
        const { Labels } = this.containerSpec(record);
        if (container.labels[CONFIG_LABEL] !== Labels[CONFIG_LABEL]) return false;
        const image = await this.docker.imageId(this.config.image);
        return image === null || image === container.imageId;
    }

    private async createContainer(id: string, name: string, spec: ContainerSpec): Promise<void> {
        if (!this.diskLimitRefused) {
            const StorageOpt = { size: `${String(this.config.diskMb)}M` };
            try {
                await this.docker.create(name, {
                    ...spec,
                    HostConfig: { ...spec.HostConfig, StorageOpt },
                });
                await this.touch(id, { diskLimitEnforced: true });
                return;
            } catch (error) {
                if (!(error instanceof DockerError) || !/storage-opt/i.test(error.message)) {
                    throw error;
                }
                this.diskLimitRefused = true;
                this.log(
                    `this Docker has no disk limit, a sandbox can use more than ${String(this.config.diskMb)} MB`,
                );
            }
        }
        await this.docker.create(name, spec);
        await this.touch(id, { diskLimitEnforced: false });
    }

    private containerSpec(record: SandboxRecord): ContainerSpec {
        const { config } = this;
        const port = String(config.gatewayPort);
        const env: Record<string, string> = {
            ...config.agentEnv,
            [ENV.sandboxId]: record.id,
            [ENV.sessionSecret]: record.secret,
            [ENV.previewHost]: previewHostname(this.urls(record.id).previewUrl),
            [ENV.gatewayPort]: port,
            [ENV.managerInternalUrl]: config.managerInternalUrl,
        };
        const spec: ContainerSpec = {
            Image: config.image,
            Env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
            Labels: {},
            ExposedPorts: { [`${port}/tcp`]: {} },
            HostConfig: {
                NanoCpus: Math.round(config.cpus * 1e9),
                Memory: config.memoryMb * 1024 * 1024,
                // The same as Memory: no swap on top.
                MemorySwap: config.memoryMb * 1024 * 1024,
                SecurityOpt: ['no-new-privileges:true'],
                // Docker's own init would keep the secret in the environment of process 1.
                Init: false,
                NetworkMode: config.network,
                Mounts: [{ Type: 'bind', Source: record.hostPath, Target: DEFAULTS.workspaceDir }],
                PortBindings: { [`${port}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: port }] },
            },
        };
        const hash = createHash('sha256')
            .update(JSON.stringify([spec, config.diskMb]))
            .digest('hex');
        spec.Labels[CONFIG_LABEL] = hash.slice(0, 16);
        return spec;
    }

    private async waitForAgent(id: string): Promise<SandboxDevState> {
        const deadline = Date.now() + this.startTimeoutMs;
        for (;;) {
            const container = await this.docker.inspect(this.name(id));
            const dev = await this.agentStatus(this.record(id), container);
            if (dev !== null) return dev;
            if (!container?.running) {
                throw unavailable(
                    REASON.startFailed,
                    `The container ended with code ${String(container?.exitCode)}. See docker logs ${this.name(id)}`,
                );
            }
            if (Date.now() > deadline) {
                throw unavailable(
                    REASON.startFailed,
                    `The agent did not answer. See docker logs ${this.name(id)}`,
                );
            }
            await Bun.sleep(100);
        }
    }

    /**
     * A plain request, not a socket, so that it does not count as somebody working.
     * By address, because Bun remembers for 30 s where a container name pointed before.
     */
    private async agentStatus(
        record: SandboxRecord,
        container: ContainerInfo | null,
    ): Promise<SandboxDevState | null> {
        if (!container?.running || container.address === null) return null;
        const { previewUrl, token } = this.session(record);
        try {
            const url = `${this.agentOrigin(container.address)}${DEFAULTS.agentPath}`;
            const response = await fetch(url, {
                headers: {
                    host: previewHostname(previewUrl),
                    authorization: `Bearer ${token}`,
                },
                signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
            });
            if (!response.ok) return null;
            return ((await response.json()) as AgentStatusResponse).dev;
        } catch {
            return null;
        }
    }

    private session(record: SandboxRecord, sessionLabel?: string): HiveSandboxSession {
        const issuedAt = Math.floor(this.now().getTime() / 1000);
        const expiresAt = issuedAt + this.config.sessionTtlSeconds;
        return {
            provider: DEFAULTS.providerId,
            sandboxId: record.id,
            ...this.urls(record.id),
            token: signSessionToken(record.secret, {
                v: DEFAULTS.protocolVersion,
                sid: record.id,
                iat: issuedAt,
                exp: expiresAt,
                ...(sessionLabel === undefined ? {} : { sub: sessionLabel }),
            }),
            tokenExpiresAt: new Date(expiresAt * 1000).toISOString(),
            ...(sessionLabel === undefined ? {} : { sessionLabel }),
        };
    }

    private async describe(
        record: SandboxRecord,
        options: { size?: boolean } = {},
    ): Promise<SandboxState> {
        const { config } = this;
        const size = options.size === true && !record.diskLimitEnforced;
        const container = await this.docker.inspect(this.name(record.id), { size });
        const dev = await this.agentStatus(record, container);
        let status: SandboxState['status'];
        if (container?.running) status = dev === null ? 'starting' : 'running';
        else status = this.failed.has(record.id) ? 'error' : 'sleeping';
        return {
            id: record.id,
            status,
            ...(record.title === undefined ? {} : { title: record.title }),
            ...(record.templateId === undefined ? {} : { templateId: record.templateId }),
            hostPath: record.hostPath,
            containerName: this.name(record.id),
            ...this.urls(record.id),
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
            lastActivityAt: record.lastActivityAt,
            lastActiveConnections: record.lastActiveConnections,
            limits: {
                cpus: config.cpus,
                memoryMb: config.memoryMb,
                diskMb: config.diskMb,
                diskLimitEnforced: record.diskLimitEnforced,
                ...(container?.writtenBytes === undefined
                    ? {}
                    : { diskUsedMb: Math.ceil(container.writtenBytes / 1024 / 1024) }),
            },
            dev: dev ?? {
                taskId: DEFAULTS.devTaskId,
                state: status === 'starting' ? 'starting' : 'stopped',
                port: config.devPort,
            },
        };
    }
}

/** Windows does not care about the direction of slashes or the case of letters. */
function samePath(left: string, right: string): boolean {
    const plain = (value: string) => {
        const slashes = value.replaceAll('\\', '/').replace(/\/+$/, '');
        return /^[a-z]:/i.test(slashes) ? slashes.toLowerCase() : slashes;
    };
    return plain(left) === plain(right);
}

async function isFile(file: string): Promise<boolean> {
    try {
        return (await stat(file)).isFile();
    } catch {
        return false;
    }
}

/** Says why a sandbox did not start, in the words of Docker where it has any. */
function startFailure(error: unknown): Error {
    if (!(error instanceof DockerError)) return error instanceof Error ? error : new Error();
    if (error.status === null) return unavailable(REASON.dockerUnavailable, error.message);
    if (/bind source path does not exist/i.test(error.message)) {
        return badRequest(REASON.hostPathMissing, error.message);
    }
    return unavailable(REASON.startFailed, error.message);
}
