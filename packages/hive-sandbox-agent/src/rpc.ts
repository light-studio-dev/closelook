import type {
    AgentErrorObject,
    AgentNotificationMap,
    AgentNotificationMethod,
} from '@onlook/hive-sandbox-contract';
import { AGENT_ERROR_CODE, JSONRPC_VERSION } from '@onlook/hive-sandbox-contract';

import type { AgentConfig } from './config';
import type { Workspace } from './paths';
import type { WatchHub } from './watch';
import { AgentError } from './errors';

export interface MethodContext {
    requestId: string;
    workspace: Workspace;
    watches: WatchHub;
    socketId: string;
    config: AgentConfig;
    notify: <M extends AgentNotificationMethod>(
        method: M,
        params: AgentNotificationMap[M],
    ) => Promise<void>;
}

export type MethodHandler = (params: unknown, ctx: MethodContext) => Promise<unknown>;

export interface OutboundMessage {
    jsonrpc: typeof JSONRPC_VERSION;
    id?: string | null;
    method?: string;
    params?: unknown;
    result?: unknown;
    error?: AgentErrorObject;
}

type ParsedFrame =
    | { ok: true; id: string; method: string; params: unknown }
    | { ok: false; id: string | null; error: AgentErrorObject };

export interface MethodOptions {
    /** The method can take long. Requests after it start without waiting for its end. */
    slow?: boolean;
}

export interface StartedRequest {
    slow: boolean;
    reply: Promise<OutboundMessage>;
}

export class RpcRouter {
    private readonly methods = new Map<string, { handler: MethodHandler; slow: boolean }>();

    register(method: string, handler: MethodHandler, options: MethodOptions = {}): void {
        this.methods.set(method, { handler, slow: options.slow ?? false });
    }

    start(raw: string, ctx: Omit<MethodContext, 'requestId'>): StartedRequest {
        const parsed = parseRequestFrame(raw);
        if (!parsed.ok) return answered(parsed.id, parsed.error);
        const method = this.methods.get(parsed.method);
        if (method === undefined) {
            return answered(parsed.id, {
                code: AGENT_ERROR_CODE.methodNotFound,
                message: 'Method not found',
            });
        }
        const context = { ...ctx, requestId: parsed.id };
        return { slow: method.slow, reply: runMethod(method.handler, parsed.params, context) };
    }
}

function answered(id: string | null, error: AgentErrorObject): StartedRequest {
    return { slow: false, reply: Promise.resolve({ jsonrpc: JSONRPC_VERSION, id, error }) };
}

async function runMethod(
    handler: MethodHandler,
    params: unknown,
    ctx: MethodContext,
): Promise<OutboundMessage> {
    try {
        const result = await handler(params, ctx);
        return { jsonrpc: JSONRPC_VERSION, id: ctx.requestId, result };
    } catch (error) {
        return { jsonrpc: JSONRPC_VERSION, id: ctx.requestId, error: errorObject(error) };
    }
}

export function createRouter(registerFiles: (router: RpcRouter) => void): RpcRouter {
    const router = new RpcRouter();
    registerFiles(router);
    router.register('ping', (params) => {
        requireObject(params);
        return Promise.resolve({ pong: true as const });
    });
    return router;
}

function parseRequestFrame(raw: string): ParsedFrame {
    let value: unknown;
    try {
        value = parseJson(raw);
    } catch {
        return {
            ok: false,
            id: null,
            error: { code: AGENT_ERROR_CODE.parseError, message: 'Parse error' },
        };
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return invalid(null);
    }
    const record = value as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id : null;
    if (record.jsonrpc !== JSONRPC_VERSION || typeof record.method !== 'string' || id === null) {
        return invalid(id);
    }
    if (!Object.prototype.hasOwnProperty.call(record, 'params')) {
        return {
            ok: false,
            id,
            error: {
                code: AGENT_ERROR_CODE.invalidParams,
                message: 'Invalid params',
                data: { reason: 'invalid_params' },
            },
        };
    }
    return { ok: true, id, method: record.method, params: record.params };
}

function invalid(id: string | null): ParsedFrame {
    return {
        ok: false,
        id,
        error: { code: AGENT_ERROR_CODE.invalidRequest, message: 'Invalid Request' },
    };
}

function errorObject(error: unknown): AgentErrorObject {
    if (error instanceof AgentError) return error.toErrorObject();
    console.error('hive-sandbox-agent: request failed', error);
    return {
        code: AGENT_ERROR_CODE.internal,
        message: 'Internal error',
        data: { reason: 'internal' },
    };
}

export function parseJson(raw: string): unknown {
    return JSON.parse(raw) as unknown;
}

export function requireObject(params: unknown): Record<string, unknown> {
    if (typeof params !== 'object' || params === null || Array.isArray(params)) {
        throw new AgentError('invalid_params', 'Invalid params');
    }
    return params as Record<string, unknown>;
}

export function requiredString(record: Record<string, unknown>, key: string): string {
    const value = record[key];
    if (typeof value !== 'string') {
        throw new AgentError('invalid_params', `Expected string ${key}`);
    }
    return value;
}

export function optionalString(record: Record<string, unknown>, key: string): string | undefined {
    if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) {
        return undefined;
    }
    const value = record[key];
    if (typeof value !== 'string') {
        throw new AgentError('invalid_params', `Expected string ${key}`);
    }
    return value;
}

export function optionalInteger(record: Record<string, unknown>, key: string): number | undefined {
    if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) {
        return undefined;
    }
    const value = record[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        throw new AgentError('invalid_params', `Expected integer ${key}`);
    }
    return value;
}

export function optionalBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
    if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) {
        return undefined;
    }
    const value = record[key];
    if (typeof value !== 'boolean') {
        throw new AgentError('invalid_params', `Expected boolean ${key}`);
    }
    return value;
}

export function optionalStringList(
    record: Record<string, unknown>,
    key: string,
): string[] | undefined {
    if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) {
        return undefined;
    }
    const value = record[key];
    if (!isStringArray(value)) {
        throw new AgentError('invalid_params', `Expected string array ${key}`);
    }
    return value;
}

function isStringArray(value: unknown): value is string[] {
    if (!Array.isArray(value)) return false;
    return value.every((item: unknown) => typeof item === 'string');
}
