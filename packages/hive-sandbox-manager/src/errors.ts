import type { ManagerErrorCode, ManagerErrorReason } from '@onlook/hive-sandbox-contract';
import { MANAGER_ERROR_CODE, MANAGER_HTTP_STATUS } from '@onlook/hive-sandbox-contract';

/** An answer the caller can act on. Anything else that is thrown becomes a 503. */
export class ManagerError extends Error {
    readonly status: number;

    constructor(
        readonly code: ManagerErrorCode,
        readonly reason: ManagerErrorReason | undefined,
        message: string,
    ) {
        super(message);
        this.name = 'ManagerError';
        this.status = MANAGER_HTTP_STATUS[code];
    }
}

export function badRequest(reason: ManagerErrorReason, message: string): ManagerError {
    return new ManagerError(MANAGER_ERROR_CODE.badRequest, reason, message);
}

export function unauthorized(reason: ManagerErrorReason, message: string): ManagerError {
    return new ManagerError(MANAGER_ERROR_CODE.unauthorized, reason, message);
}

export function unavailable(reason: ManagerErrorReason, message: string): ManagerError {
    return new ManagerError(MANAGER_ERROR_CODE.unavailable, reason, message);
}

export function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
