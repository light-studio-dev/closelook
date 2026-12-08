import type {
    AgentErrorData,
    AgentErrorObject,
    AgentErrorReason,
} from '@onlook/hive-sandbox-contract';
import { AGENT_ERROR_CODE_BY_REASON } from '@onlook/hive-sandbox-contract';

export class AgentError extends Error {
    readonly reason: AgentErrorReason;
    readonly data: AgentErrorData;

    constructor(reason: AgentErrorReason, message: string, extra?: Omit<AgentErrorData, 'reason'>) {
        super(message);
        this.name = 'AgentError';
        this.reason = reason;
        this.data = { reason, ...extra };
    }

    toErrorObject(): AgentErrorObject {
        return {
            code: AGENT_ERROR_CODE_BY_REASON[this.reason],
            message: this.message,
            data: this.data,
        };
    }
}

export function fsErrorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
    const code = error.code;
    return typeof code === 'string' ? code : undefined;
}

/** Map a filesystem failure onto a protocol error. Unexpected codes become internal. */
export function mapFsError(error: unknown, path: string): AgentError {
    if (error instanceof AgentError) return error;
    const code = fsErrorCode(error);
    if (code === 'ENOENT') return new AgentError('not_found', 'Not found', { path });
    if (code === 'EEXIST') return new AgentError('already_exists', 'Already exists', { path });
    if (code === 'ENOTDIR') return new AgentError('not_a_directory', 'Not a directory', { path });
    if (code === 'EISDIR') return new AgentError('not_a_file', 'Not a file', { path });
    if (code === 'ENOTEMPTY') {
        return new AgentError('conflict', 'Directory is not empty', { path });
    }
    console.error('hive-sandbox-agent: filesystem error', error);
    return new AgentError('internal', 'Internal error');
}
