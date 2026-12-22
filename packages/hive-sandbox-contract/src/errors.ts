import type { JsonValue } from './json';

export const MANAGER_ERROR_CODE = {
    unauthorized: 'unauthorized',
    badRequest: 'bad_request',
    notFound: 'not_found',
    conflict: 'conflict',
    notImplemented: 'not_implemented',
    unavailable: 'unavailable',
} as const;

export type ManagerErrorCode = (typeof MANAGER_ERROR_CODE)[keyof typeof MANAGER_ERROR_CODE];

export const MANAGER_HTTP_STATUS: Record<ManagerErrorCode, number> = {
    unauthorized: 401,
    bad_request: 400,
    not_found: 404,
    conflict: 409,
    not_implemented: 501,
    unavailable: 503,
};

export const MANAGER_ERROR_REASON = {
    missingCredentials: 'missing_credentials',
    invalidCredentials: 'invalid_credentials',
    invalidId: 'invalid_id',
    invalidBody: 'invalid_body',
    projectDirUnset: 'project_dir_unset',
    hostPathMissing: 'host_path_missing',
    hostPathNotAllowed: 'host_path_not_allowed',
    sandboxNotFound: 'sandbox_not_found',
    dockerUnavailable: 'docker_unavailable',
    startFailed: 'start_failed',
    notImplemented: 'not_implemented',
    activitySignature: 'activity_signature',
    activitySkew: 'activity_skew',
} as const;

export type ManagerErrorReason = (typeof MANAGER_ERROR_REASON)[keyof typeof MANAGER_ERROR_REASON];

export interface ManagerErrorBody {
    error: {
        code: ManagerErrorCode;
        message: string;
        reason?: ManagerErrorReason;
        details?: JsonValue;
    };
}

/** JSON-RPC 2.0 codes plus the hive-sandbox application range. */
export const AGENT_ERROR_CODE = {
    parseError: -32700,
    invalidRequest: -32600,
    methodNotFound: -32601,
    invalidParams: -32602,
    internal: -32603,
    unauthorized: -32001,
    notFound: -32002,
    alreadyExists: -32003,
    forbiddenPath: -32004,
    notAFile: -32005,
    conflict: -32006,
    notADirectory: -32007,
    commandFailed: -32010,
    taskNotFound: -32011,
    notImplemented: -32012,
} as const;

export type AgentErrorCode = (typeof AGENT_ERROR_CODE)[keyof typeof AGENT_ERROR_CODE];

export const AGENT_ERROR_REASON = {
    unauthorized: 'unauthorized',
    notFound: 'not_found',
    alreadyExists: 'already_exists',
    forbiddenPath: 'forbidden_path',
    notAFile: 'not_a_file',
    notADirectory: 'not_a_directory',
    conflict: 'conflict',
    commandFailed: 'command_failed',
    taskNotFound: 'task_not_found',
    notImplemented: 'not_implemented',
    invalidParams: 'invalid_params',
    internal: 'internal',
} as const;

export type AgentErrorReason = (typeof AGENT_ERROR_REASON)[keyof typeof AGENT_ERROR_REASON];

export const AGENT_ERROR_CODE_BY_REASON: Record<AgentErrorReason, AgentErrorCode> = {
    unauthorized: AGENT_ERROR_CODE.unauthorized,
    not_found: AGENT_ERROR_CODE.notFound,
    already_exists: AGENT_ERROR_CODE.alreadyExists,
    forbidden_path: AGENT_ERROR_CODE.forbiddenPath,
    not_a_file: AGENT_ERROR_CODE.notAFile,
    not_a_directory: AGENT_ERROR_CODE.notADirectory,
    conflict: AGENT_ERROR_CODE.conflict,
    command_failed: AGENT_ERROR_CODE.commandFailed,
    task_not_found: AGENT_ERROR_CODE.taskNotFound,
    not_implemented: AGENT_ERROR_CODE.notImplemented,
    invalid_params: AGENT_ERROR_CODE.invalidParams,
    internal: AGENT_ERROR_CODE.internal,
};

export interface AgentErrorData {
    reason: AgentErrorReason;
    path?: string;
    exitCode?: number;
    output?: string;
}

export interface AgentErrorObject {
    code: AgentErrorCode;
    message: string;
    data?: AgentErrorData;
}

export const WS_CLOSE_CODE = {
    normal: 1000,
    messageTooBig: 1009,
    internal: 1011,
    unsupportedVersion: 4400,
    unauthorized: 4401,
    sandboxMismatch: 4404,
} as const;

export type WsCloseCode = (typeof WS_CLOSE_CODE)[keyof typeof WS_CLOSE_CODE];
