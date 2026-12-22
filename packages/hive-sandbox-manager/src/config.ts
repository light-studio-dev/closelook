import { FORBIDDEN_LISTEN_PORTS } from '@onlook/hive-sandbox-agent/config';
import {
    buildPreviewUrl,
    HIVE_SANDBOX_DEFAULTS as DEFAULTS,
    HIVE_SANDBOX_ENV as ENV,
} from '@onlook/hive-sandbox-contract';

export interface ManagerConfig {
    serviceKey: string;
    port: number;
    /** Folder on the host. Null until `SANDBOX_PROJECT_DIR` is set. */
    projectDir: string | null;
    /** The same folder as the manager sees it, to notice that it is missing. */
    projectMount: string | null;
    previewBaseUrl: string;
    gatewayPort: number;
    devPort: number;
    managerInternalUrl: string;
    containerPrefix: string;
    network: string;
    image: string;
    stateDir: string;
    idleTimeoutSeconds: number;
    sessionTtlSeconds: number;
    sessionClockSkewSeconds: number;
    cpus: number;
    memoryMb: number;
    diskMb: number;
    /** Settings of the agent that were set for the manager. Every sandbox gets them. */
    agentEnv: Record<string, string>;
}

const MIN_KEY_LENGTH = 16;

const AGENT_SETTINGS = [
    ENV.activityIntervalSeconds,
    ENV.sessionClockSkewSeconds,
    ENV.devCommand,
    ENV.devPort,
    ENV.setupCommand,
    ENV.setupTimeoutSeconds,
    ENV.watchPolling,
    ENV.watchPollMs,
    ENV.archiveChunkBytes,
    ENV.taskLogBytes,
    ENV.execTimeoutMs,
    ENV.maxMessageBytes,
];

/** Throws when a setting cannot work, so that the manager does not start with it. */
export function loadConfig(env: Record<string, string | undefined>): ManagerConfig {
    /** Compose passes a variable that is not set as an empty value. */
    const read = (name: string): string | null => {
        const value = env[name]?.trim() ?? '';
        return value === '' ? null : value;
    };
    const number = (name: string, fallback: number, whole = true): number => {
        const raw = read(name);
        if (raw === null) return fallback;
        const value = Number(raw);
        if (!Number.isFinite(value) || value <= 0 || (whole && !Number.isInteger(value))) {
            throw new Error(`${name} must be a number above zero, not ${raw}`);
        }
        return value;
    };
    const port = (name: string, fallback: number): number => {
        const value = number(name, fallback);
        if (value > 65535) throw new Error(`${name} is not a port: ${String(value)}`);
        if (FORBIDDEN_LISTEN_PORTS.has(value)) {
            throw new Error(`${name} is a port that Closelook uses: ${String(value)}`);
        }
        return value;
    };

    const serviceKey = read(ENV.serviceKey);
    if (serviceKey === null || serviceKey.length < MIN_KEY_LENGTH) {
        throw new Error(
            `${ENV.serviceKey} must be set and have at least ${String(MIN_KEY_LENGTH)} characters`,
        );
    }
    if (number(ENV.maxRunning, DEFAULTS.maxRunning) !== 1) {
        throw new Error(`${ENV.maxRunning} must be 1: all sandboxes share one gateway port`);
    }
    const containerPrefix = read(ENV.containerPrefix) ?? DEFAULTS.containerPrefix;
    if (!/^hive-sandbox-[a-z0-9-]*$/.test(containerPrefix)) {
        throw new Error(`${ENV.containerPrefix} must start with ${DEFAULTS.containerPrefix}`);
    }
    const previewBaseUrl = read(ENV.previewBaseUrl) ?? DEFAULTS.previewBaseUrl;
    const managerPort = port(ENV.managerPort, DEFAULTS.managerPort);
    const gatewayPort = port(ENV.gatewayPort, DEFAULTS.gatewayPort);
    if (managerPort === gatewayPort) {
        throw new Error(`${ENV.managerPort} and ${ENV.gatewayPort} must differ`);
    }
    buildPreviewUrl('sbx00000000', { template: previewBaseUrl, port: gatewayPort });

    const agentEnv: Record<string, string> = {};
    for (const name of AGENT_SETTINGS) {
        const value = read(name);
        if (value !== null) agentEnv[name] = value;
    }
    return {
        serviceKey,
        port: managerPort,
        projectDir: read(ENV.projectDir),
        projectMount: read(ENV.projectMount),
        previewBaseUrl,
        gatewayPort,
        devPort: number(ENV.devPort, DEFAULTS.devPort),
        managerInternalUrl: read(ENV.managerInternalUrl) ?? DEFAULTS.managerInternalUrl,
        containerPrefix,
        network: read(ENV.network) ?? DEFAULTS.networkName,
        image: read(ENV.image) ?? DEFAULTS.image,
        stateDir: read(ENV.stateDir) ?? DEFAULTS.stateDir,
        idleTimeoutSeconds: number(ENV.idleTimeoutSeconds, DEFAULTS.idleTimeoutSeconds),
        sessionTtlSeconds: number(ENV.sessionTtlSeconds, DEFAULTS.sessionTtlSeconds),
        sessionClockSkewSeconds: number(
            ENV.sessionClockSkewSeconds,
            DEFAULTS.sessionClockSkewSeconds,
        ),
        cpus: number(ENV.cpus, DEFAULTS.cpus, false),
        memoryMb: number(ENV.memoryMb, DEFAULTS.memoryMb),
        diskMb: number(ENV.diskMb, DEFAULTS.diskMb),
        agentEnv,
    };
}
