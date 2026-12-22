/**
 * Environment variable names and defaults shared by Closelook, the manager
 * and the in-container agent. Normative description: docs/hive-sandbox/spec.md.
 */

export const HIVE_SANDBOX_PROTOCOL_VERSION = 1 as const;

/** Value of `CODE_PROVIDER` that selects HiveSandboxProvider. T8 adds it to the enum. */
export const HIVE_SANDBOX_PROVIDER_ID = 'hive_sandbox' as const;

export const HIVE_SANDBOX_ENV = {
    codeProvider: 'CODE_PROVIDER',
    previewBaseUrl: 'SANDBOX_PREVIEW_BASE_URL',
    gatewayPort: 'SANDBOX_GATEWAY_PORT',
    managerPort: 'SANDBOX_MANAGER_PORT',
    managerHost: 'SANDBOX_MANAGER_HOST',
    managerUrl: 'SANDBOX_MANAGER_URL',
    managerInternalUrl: 'SANDBOX_MANAGER_INTERNAL_URL',
    serviceKey: 'SANDBOX_SERVICE_KEY',
    projectDir: 'SANDBOX_PROJECT_DIR',
    projectMount: 'SANDBOX_PROJECT_MOUNT',
    stateDir: 'SANDBOX_STATE_DIR',
    image: 'SANDBOX_IMAGE',
    network: 'SANDBOX_NETWORK',
    workspaceDir: 'SANDBOX_WORKSPACE_DIR',
    containerPrefix: 'SANDBOX_CONTAINER_PREFIX',
    idleTimeoutSeconds: 'SANDBOX_IDLE_TIMEOUT_SECONDS',
    activityIntervalSeconds: 'SANDBOX_ACTIVITY_INTERVAL_SECONDS',
    sessionTtlSeconds: 'SANDBOX_SESSION_TTL_SECONDS',
    sessionClockSkewSeconds: 'SANDBOX_SESSION_CLOCK_SKEW_SECONDS',
    devCommand: 'SANDBOX_DEV_COMMAND',
    devPort: 'SANDBOX_DEV_PORT',
    setupCommand: 'SANDBOX_SETUP_COMMAND',
    setupTimeoutSeconds: 'SANDBOX_SETUP_TIMEOUT_SECONDS',
    watchPolling: 'SANDBOX_WATCH_POLLING',
    watchPollMs: 'SANDBOX_WATCH_POLL_MS',
    cpus: 'SANDBOX_CPUS',
    memoryMb: 'SANDBOX_MEMORY_MB',
    diskMb: 'SANDBOX_DISK_MB',
    maxRunning: 'SANDBOX_MAX_RUNNING',
    archiveChunkBytes: 'SANDBOX_ARCHIVE_CHUNK_BYTES',
    taskLogBytes: 'SANDBOX_TASK_LOG_BYTES',
    execTimeoutMs: 'SANDBOX_EXEC_TIMEOUT_MS',
    maxMessageBytes: 'SANDBOX_MAX_MESSAGE_BYTES',
    sandboxId: 'SANDBOX_ID',
    sessionSecret: 'SANDBOX_SESSION_SECRET',
    previewHost: 'SANDBOX_PREVIEW_HOST',
} as const;

export type HiveSandboxEnvName = (typeof HIVE_SANDBOX_ENV)[keyof typeof HIVE_SANDBOX_ENV];

export const HIVE_SANDBOX_DEFAULTS = {
    protocolVersion: HIVE_SANDBOX_PROTOCOL_VERSION,
    providerId: HIVE_SANDBOX_PROVIDER_ID,
    /** `{id}` is required. `{port}` is optional and is the gateway port, not the dev port. */
    previewBaseUrl: 'http://{id}.sbx.localhost:{port}',
    previewHostSuffix: '.sbx.localhost',
    gatewayPort: 13500,
    managerPort: 13600,
    managerHost: '127.0.0.1',
    managerInternalUrl: 'http://hive-sandbox-manager:13600',
    workspaceDir: '/workspace',
    containerPrefix: 'hive-sandbox-',
    managerContainerName: 'hive-sandbox-manager',
    stateVolumeName: 'hive-sandbox-state',
    networkName: 'hive-sandbox-net',
    image: 'hive-sandbox-base',
    stateDir: '/state',
    /** 15 minutes. */
    idleTimeoutSeconds: 900,
    activityIntervalSeconds: 60,
    /** 1 hour. Open sockets stay up after expiry; a new token is issued by start. */
    sessionTtlSeconds: 3600,
    sessionClockSkewSeconds: 30,
    devCommand: 'bun run dev',
    devPort: 3000,
    devTaskId: 'dev',
    setupCommand: 'bun install',
    /** 30 minutes. On a slow connection the packages of the demo site alone took 11. */
    setupTimeoutSeconds: 1800,
    watchPolling: true,
    watchPollMs: 1000,
    cpus: 1,
    memoryMb: 2048,
    diskMb: 3072,
    maxRunning: 1,
    archiveChunkBytes: 262144,
    taskLogBytes: 524288,
    execTimeoutMs: 60000,
    maxMessageBytes: 33554432,
    agentPath: '/_agent',
    /** How many leading bytes are scanned for a NUL when classifying a file. */
    binarySniffBytes: 8192,
} as const;

/**
 * Used when `fs.archive` omits `excludes`.
 * Kept in sync with `EXCLUDED_SYNC_PATHS` in `packages/constants/src/files.ts`.
 * `fs.list` does not apply this list unless the caller sends it.
 * `fs.watch` always excludes `node_modules` and `.next`, then adds the caller's list.
 */
export const DEFAULT_ARCHIVE_EXCLUDES = [
    'node_modules',
    'dist',
    'build',
    '.git',
    '.next',
    'static',
    'out',
    '.next-prod',
    '.onlook',
    'public/onlook-preload-script.js',
] as const;

/**
 * Extensions returned as binary even when the sniffed prefix has no NUL byte.
 * SVG is text: CodeSandbox treats it as an image, this contract does not.
 */
export const DEFAULT_BINARY_EXTENSIONS = [
    '.jpg',
    '.jpeg',
    '.png',
    '.gif',
    '.bmp',
    '.ico',
    '.webp',
    '.pdf',
    '.zip',
    '.tar',
    '.gz',
    '.rar',
    '.7z',
    '.mp3',
    '.mp4',
    '.wav',
    '.avi',
    '.mov',
    '.woff',
    '.woff2',
    '.ttf',
    '.eot',
    '.otf',
    '.wasm',
] as const;

/**
 * Exactly the ids the manager generates: `sbx` plus 8 lowercase hex digits.
 * `hive-sandbox-` + this id cannot equal the manager container `hive-sandbox-manager`.
 */
export const SANDBOX_ID_PATTERN = '^sbx[0-9a-f]{8}$';
