/**
 * Types for the hive-sandbox manager REST API and the agent WebSocket protocol.
 * Normative text: docs/hive-sandbox/spec.md.
 * This package has no service runtime.
 */

export {
    AGENT_ERROR_CODE,
    AGENT_ERROR_CODE_BY_REASON,
    AGENT_ERROR_REASON,
    MANAGER_ERROR_CODE,
    MANAGER_ERROR_REASON,
    MANAGER_HTTP_STATUS,
    WS_CLOSE_CODE,
} from './errors';
export type {
    AgentErrorCode,
    AgentErrorData,
    AgentErrorObject,
    AgentErrorReason,
    ManagerErrorBody,
    ManagerErrorCode,
    ManagerErrorReason,
    WsCloseCode,
} from './errors';

export type { JsonPrimitive, JsonValue } from './json';

export {
    DEFAULT_ARCHIVE_EXCLUDES,
    DEFAULT_BINARY_EXTENSIONS,
    HIVE_SANDBOX_DEFAULTS,
    HIVE_SANDBOX_ENV,
    HIVE_SANDBOX_PROTOCOL_VERSION,
    HIVE_SANDBOX_PROVIDER_ID,
    SANDBOX_ID_PATTERN,
} from './config';
export type { HiveSandboxEnvName } from './config';

export {
    ACTIVITY_SIGNATURE_HEADER,
    AGENT_PROTOCOL_QUERY_PARAM,
    AGENT_TOKEN_QUERY_PARAM,
    AUTHORIZATION_HEADER,
    BEARER_SCHEME,
    SESSION_TOKEN_PREFIX,
} from './session';
export type { HiveSandboxSession, SessionTokenPayload } from './session';

export { MANAGER_API_PREFIX, MANAGER_ROUTES } from './manager';
export type {
    ActivityReportRequest,
    ActivityReportResponse,
    AgentStatusResponse,
    CreateSandboxFromGitRequest,
    CreateSandboxRequest,
    CreateSandboxResponse,
    DeleteSandboxResponse,
    DevTaskState,
    ForkSandboxRequest,
    HealthResponse,
    ListSandboxesResponse,
    ManagerRoute,
    NotImplementedBody,
    SandboxDevState,
    SandboxLimits,
    SandboxPhase,
    SandboxState,
    SleepSandboxResponse,
    StartSandboxRequest,
    StartSandboxResponse,
} from './manager';

export { JSONRPC_VERSION } from './agent';
export type {
    AgentFailure,
    AgentMethodMap,
    AgentNotification,
    AgentNotificationMap,
    AgentNotificationMethod,
    AgentRequest,
    AgentRequestMethod,
    AgentServerMessage,
    AgentSuccess,
    EmptyParams,
    ExecOpenResult,
    ExecOutputParams,
    ExecProcessParams,
    ExecProcessResult,
    ExecRunParams,
    ExecRunResult,
    ExecSpawnParams,
    FileKind,
    FsArchiveChunkParams,
    FsArchiveParams,
    FsArchiveResult,
    FsBinaryFile,
    FsCopyParams,
    FsFileContent,
    FsListEntry,
    FsListParams,
    FsListResult,
    FsOkResult,
    FsPathParams,
    FsRemoveParams,
    FsRenameParams,
    FsStatParams,
    FsStatResult,
    FsTextFile,
    FsUnwatchParams,
    FsWatchEventParams,
    FsWatchParams,
    FsWatchResult,
    FsWriteParams,
    GitStatusResult,
    PingResult,
    PtyCreateParams,
    PtyCreateResult,
    PtyOpenParams,
    PtyOpenResult,
    PtyExitParams,
    PtyOutputParams,
    PtyResizeParams,
    PtyRunParams,
    PtySessionParams,
    PtyWriteParams,
    TaskGetParams,
    TaskInfo,
    TaskOpenResult,
    TaskSetupResult,
    TaskState,
} from './agent';

export {
    buildAgentUrl,
    buildPreviewUrl,
    containerName,
    isSandboxId,
    previewHostname,
} from './urls';
export type { PreviewUrlOptions } from './urls';

export { PROVIDER_OPERATION_MAP } from './mapping';
export type {
    ContractEndpoint,
    ContractOperation,
    OperationScope,
    OperationSide,
    ProviderMapIsComplete,
    ProviderOperationMapping,
    ProviderProjectList,
    ProviderProjectListItem,
} from './mapping';
