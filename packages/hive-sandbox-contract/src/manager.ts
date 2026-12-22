import type { TaskState } from './agent';
import type { HIVE_SANDBOX_DEFAULTS } from './config';
import type { ManagerErrorBody } from './errors';
import type { HiveSandboxSession } from './session';

export const MANAGER_API_PREFIX = '/v1' as const;

export const MANAGER_ROUTES = {
    health: 'GET /v1/health',
    create: 'POST /v1/sandboxes',
    list: 'GET /v1/sandboxes',
    get: 'GET /v1/sandboxes/:id',
    start: 'POST /v1/sandboxes/:id/start',
    sleep: 'POST /v1/sandboxes/:id/sleep',
    delete: 'DELETE /v1/sandboxes/:id',
    activity: 'POST /v1/sandboxes/:id/activity',
    fork: 'POST /v1/sandboxes/:id/fork',
    fromGit: 'POST /v1/sandboxes/from-git',
} as const;

export type ManagerRoute = (typeof MANAGER_ROUTES)[keyof typeof MANAGER_ROUTES];

export type SandboxPhase = 'starting' | 'running' | 'sleeping' | 'deleted' | 'error';

/** Same union as the agent `TaskState`, including `starting`. */
export type DevTaskState = TaskState;

export interface SandboxLimits {
    cpus: number;
    memoryMb: number;
    diskMb: number;
    /** False when the Docker daemon rejected the disk limit. See design question R1. */
    diskLimitEnforced: boolean;
    /**
     * What the sandbox has written outside the project folder. Only in
     * `GET /v1/sandboxes/:id`, and only while `diskLimitEnforced` is false.
     */
    diskUsedMb?: number;
}

export interface SandboxDevState {
    taskId: typeof HIVE_SANDBOX_DEFAULTS.devTaskId;
    state: DevTaskState;
    /** Port inside the container. Not published on the host. */
    port: number;
}

/** Answer of the agent to `GET /_agent` with a session token and no WebSocket upgrade. */
export interface AgentStatusResponse {
    dev: SandboxDevState;
}

export interface SandboxState {
    id: string;
    status: SandboxPhase;
    title?: string;
    templateId?: string;
    hostPath: string;
    containerName: string;
    previewUrl: string;
    agentUrl: string;
    createdAt: string;
    /** ISO-8601. Last change to this manager record, not a project-file mtime. */
    updatedAt: string;
    /** ISO-8601 time of the activity report that `lastActiveConnections` came from. */
    lastActivityAt: string | null;
    /**
     * `activeConnections` from the latest accepted activity report.
     * `null` until that first report. Idle sleep uses this, not a missing report.
     */
    lastActiveConnections: number | null;
    limits: SandboxLimits;
    dev: SandboxDevState;
}

export interface HealthResponse {
    ok: true;
    protocolVersion: typeof HIVE_SANDBOX_DEFAULTS.protocolVersion;
}

export interface CreateSandboxRequest {
    title?: string;
    /** Stored as metadata. MVP does not copy template files; the bind-mounted folder is the project. */
    templateId?: string;
    tags?: string[];
    /**
     * Absolute host path. Omit to use `SANDBOX_PROJECT_DIR`.
     * In the MVP the value must equal `SANDBOX_PROJECT_DIR`.
     */
    hostPath?: string;
}

export interface CreateSandboxResponse {
    id: string;
    status: 'starting' | 'running';
    title?: string;
    templateId?: string;
    hostPath: string;
    containerName: string;
    previewUrl: string;
    agentUrl: string;
    createdAt: string;
}

export interface ListSandboxesResponse {
    sandboxes: SandboxState[];
}

export interface StartSandboxRequest {
    /** Becomes `SessionTokenPayload.sub`. Maps to `CreateSessionInput.args.id`. */
    sessionLabel?: string;
}

export interface StartSandboxResponse {
    /** Gateway is accepting connections. The dev server may still be `starting`. */
    status: 'running';
    dev: SandboxDevState;
    /** Present when this call stopped another running sandbox to honour the one-at-a-time limit. */
    sleptSandboxId?: string;
    session: HiveSandboxSession;
}

export interface SleepSandboxResponse {
    id: string;
    status: 'sleeping';
}

export interface DeleteSandboxResponse {
    id: string;
    status: 'deleted';
    /** The host project folder is never removed. */
    hostPathPreserved: true;
}

export interface ActivityReportRequest {
    /** ISO-8601. Rejected when skewed more than `SANDBOX_SESSION_CLOCK_SKEW_SECONDS`. */
    at: string;
    activeConnections: number;
}

export interface ActivityReportResponse {
    id: string;
    lastActivityAt: string;
    lastActiveConnections: number;
    status: SandboxPhase;
}

export interface ForkSandboxRequest {
    title?: string;
    tags?: string[];
}

export interface CreateSandboxFromGitRequest {
    repoUrl: string;
    branch: string;
}

/** Body of `POST /fork` and `POST /from-git` for the whole MVP. */
export type NotImplementedBody = ManagerErrorBody;
