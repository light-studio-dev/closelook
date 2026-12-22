import {
    buildPreviewUrl,
    HIVE_SANDBOX_DEFAULTS,
    HIVE_SANDBOX_ENV,
    isSandboxId,
    previewHostname,
} from '@onlook/hive-sandbox-contract';

/** Ports Closelook already uses. The agent must not bind them. */
export const FORBIDDEN_LISTEN_PORTS = new Set<number>([
    3100, 8083, 55320, 55321, 55322, 55323, 55324, 55325, 55326, 55327, 55328, 55329,
]);

export interface AgentConfig {
    sandboxId: string;
    sessionSecret: string;
    workspaceDir: string;
    listenHost: string;
    port: number;
    previewHost: string | null;
    watchPolling: boolean;
    watchPollMs: number;
    /** Inotify in addition to polling. Tests turn this off to prove the poller. */
    watchNative: boolean;
    archiveChunkBytes: number;
    maxMessageBytes: number;
    binarySniffBytes: number;
    activityIntervalSeconds: number;
    sessionClockSkewSeconds: number;
    devCommand: string;
    devPort: number;
    setupCommand: string;
    setupTimeoutSeconds: number;
    taskLogBytes: number;
    execTimeoutMs: number;
    /** Tests turn this off. The container always starts the dev task. */
    startDevTask: boolean;
    /** Null skips activity reports. The env default points at the manager. */
    managerInternalUrl: string | null;
    now: () => Date;
}

export type AgentConfigInput = Pick<AgentConfig, 'sandboxId' | 'sessionSecret' | 'workspaceDir'> &
    Partial<Omit<AgentConfig, 'sandboxId' | 'sessionSecret' | 'workspaceDir'>>;

export function resolveConfig(input: AgentConfigInput): AgentConfig {
    const port = input.port ?? HIVE_SANDBOX_DEFAULTS.gatewayPort;
    if (port !== 0 && FORBIDDEN_LISTEN_PORTS.has(port)) {
        throw new Error(`Refusing to listen on port ${String(port)}`);
    }
    const watchPollMs = input.watchPollMs ?? HIVE_SANDBOX_DEFAULTS.watchPollMs;
    if (watchPollMs < 1) throw new Error('SANDBOX_WATCH_POLL_MS must be at least 1');
    const archiveChunkBytes = input.archiveChunkBytes ?? HIVE_SANDBOX_DEFAULTS.archiveChunkBytes;
    if (archiveChunkBytes < 1) throw new Error('SANDBOX_ARCHIVE_CHUNK_BYTES must be at least 1');
    const devPort = input.devPort ?? HIVE_SANDBOX_DEFAULTS.devPort;
    if (!Number.isInteger(devPort) || devPort < 1 || devPort > 65535) {
        throw new Error(`Invalid SANDBOX_DEV_PORT: ${String(devPort)}`);
    }
    if (port !== 0 && port === devPort) {
        throw new Error('SANDBOX_DEV_PORT must not equal SANDBOX_GATEWAY_PORT');
    }
    const setupTimeoutSeconds =
        input.setupTimeoutSeconds ?? HIVE_SANDBOX_DEFAULTS.setupTimeoutSeconds;
    if (!Number.isInteger(setupTimeoutSeconds) || setupTimeoutSeconds < 1) {
        throw new Error('SANDBOX_SETUP_TIMEOUT_SECONDS must be at least 1');
    }
    const taskLogBytes = input.taskLogBytes ?? HIVE_SANDBOX_DEFAULTS.taskLogBytes;
    if (!Number.isInteger(taskLogBytes) || taskLogBytes < 1) {
        throw new Error('SANDBOX_TASK_LOG_BYTES must be at least 1');
    }
    const execTimeoutMs = input.execTimeoutMs ?? HIVE_SANDBOX_DEFAULTS.execTimeoutMs;
    if (!Number.isInteger(execTimeoutMs) || execTimeoutMs < 1) {
        throw new Error('SANDBOX_EXEC_TIMEOUT_MS must be at least 1');
    }
    const devCommand = input.devCommand ?? HIVE_SANDBOX_DEFAULTS.devCommand;
    const setupCommand = input.setupCommand ?? HIVE_SANDBOX_DEFAULTS.setupCommand;
    if (devCommand === '' || setupCommand === '') {
        throw new Error('SANDBOX_DEV_COMMAND and SANDBOX_SETUP_COMMAND must not be empty');
    }
    const managerInternalUrl = input.managerInternalUrl ?? null;
    return {
        sandboxId: input.sandboxId,
        sessionSecret: input.sessionSecret,
        workspaceDir: input.workspaceDir,
        listenHost: input.listenHost ?? '0.0.0.0',
        port,
        previewHost: input.previewHost ?? null,
        watchPolling: input.watchPolling ?? HIVE_SANDBOX_DEFAULTS.watchPolling,
        watchPollMs,
        watchNative: input.watchNative ?? true,
        archiveChunkBytes,
        maxMessageBytes: input.maxMessageBytes ?? HIVE_SANDBOX_DEFAULTS.maxMessageBytes,
        binarySniffBytes: input.binarySniffBytes ?? HIVE_SANDBOX_DEFAULTS.binarySniffBytes,
        activityIntervalSeconds:
            input.activityIntervalSeconds ?? HIVE_SANDBOX_DEFAULTS.activityIntervalSeconds,
        sessionClockSkewSeconds:
            input.sessionClockSkewSeconds ?? HIVE_SANDBOX_DEFAULTS.sessionClockSkewSeconds,
        devCommand,
        devPort,
        setupCommand,
        setupTimeoutSeconds,
        taskLogBytes,
        execTimeoutMs,
        startDevTask: input.startDevTask ?? true,
        managerInternalUrl:
            managerInternalUrl === undefined || managerInternalUrl === ''
                ? null
                : managerInternalUrl,
        now: input.now ?? (() => new Date()),
    };
}

export type EnvConfigResult = { ok: true; config: AgentConfig } | { ok: false; reason: string };

/**
 * Reads the process environment. Missing id or secret is not fatal: the image
 * stays up so `docker exec` still works until the manager injects them (T6).
 */
export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): EnvConfigResult {
    const sandboxId = env[HIVE_SANDBOX_ENV.sandboxId] ?? '';
    const sessionSecret = env[HIVE_SANDBOX_ENV.sessionSecret] ?? '';
    if (sandboxId === '' || sessionSecret === '') {
        return {
            ok: false,
            reason: 'SANDBOX_ID or SANDBOX_SESSION_SECRET is unset',
        };
    }
    if (!isSandboxId(sandboxId)) {
        throw new Error(`Invalid SANDBOX_ID: ${sandboxId}`);
    }
    const previewRaw = env[HIVE_SANDBOX_ENV.previewHost] ?? '';
    const managerRaw = env[HIVE_SANDBOX_ENV.managerInternalUrl];
    return {
        ok: true,
        config: resolveConfig({
            sandboxId,
            sessionSecret,
            workspaceDir: env[HIVE_SANDBOX_ENV.workspaceDir] ?? HIVE_SANDBOX_DEFAULTS.workspaceDir,
            port: readInt(env, HIVE_SANDBOX_ENV.gatewayPort, HIVE_SANDBOX_DEFAULTS.gatewayPort),
            // Null would turn the check off and serve the preview under any name.
            previewHost:
                previewRaw === ''
                    ? previewHostname(buildPreviewUrl(sandboxId))
                    : hostnameOnly(previewRaw),
            watchPolling: readBool(
                env,
                HIVE_SANDBOX_ENV.watchPolling,
                HIVE_SANDBOX_DEFAULTS.watchPolling,
            ),
            watchPollMs: readInt(
                env,
                HIVE_SANDBOX_ENV.watchPollMs,
                HIVE_SANDBOX_DEFAULTS.watchPollMs,
            ),
            archiveChunkBytes: readInt(
                env,
                HIVE_SANDBOX_ENV.archiveChunkBytes,
                HIVE_SANDBOX_DEFAULTS.archiveChunkBytes,
            ),
            maxMessageBytes: readInt(
                env,
                HIVE_SANDBOX_ENV.maxMessageBytes,
                HIVE_SANDBOX_DEFAULTS.maxMessageBytes,
            ),
            activityIntervalSeconds: readInt(
                env,
                HIVE_SANDBOX_ENV.activityIntervalSeconds,
                HIVE_SANDBOX_DEFAULTS.activityIntervalSeconds,
            ),
            sessionClockSkewSeconds: readInt(
                env,
                HIVE_SANDBOX_ENV.sessionClockSkewSeconds,
                HIVE_SANDBOX_DEFAULTS.sessionClockSkewSeconds,
            ),
            devCommand: readString(
                env,
                HIVE_SANDBOX_ENV.devCommand,
                HIVE_SANDBOX_DEFAULTS.devCommand,
            ),
            devPort: readInt(env, HIVE_SANDBOX_ENV.devPort, HIVE_SANDBOX_DEFAULTS.devPort),
            setupCommand: readString(
                env,
                HIVE_SANDBOX_ENV.setupCommand,
                HIVE_SANDBOX_DEFAULTS.setupCommand,
            ),
            setupTimeoutSeconds: readInt(
                env,
                HIVE_SANDBOX_ENV.setupTimeoutSeconds,
                HIVE_SANDBOX_DEFAULTS.setupTimeoutSeconds,
            ),
            taskLogBytes: readInt(
                env,
                HIVE_SANDBOX_ENV.taskLogBytes,
                HIVE_SANDBOX_DEFAULTS.taskLogBytes,
            ),
            execTimeoutMs: readInt(
                env,
                HIVE_SANDBOX_ENV.execTimeoutMs,
                HIVE_SANDBOX_DEFAULTS.execTimeoutMs,
            ),
            managerInternalUrl:
                managerRaw === undefined
                    ? HIVE_SANDBOX_DEFAULTS.managerInternalUrl
                    : managerRaw === ''
                      ? null
                      : managerRaw,
        }),
    };
}

function readString(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    return raw;
}

function readInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) {
        throw new Error(`Invalid ${name}: ${raw}`);
    }
    return value;
}

function readBool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    if (raw === 'true' || raw === '1') return true;
    if (raw === 'false' || raw === '0') return false;
    throw new Error(`Invalid ${name}: ${raw}`);
}

function hostnameOnly(value: string): string {
    if (value.startsWith('[')) {
        const end = value.indexOf(']');
        return end === -1 ? value : value.slice(1, end);
    }
    const colon = value.lastIndexOf(':');
    if (colon === -1) return value;
    return value.slice(0, colon);
}
