import { AgentError } from '../src/errors';

export interface RpcErrorBody {
    code: number;
    message: string;
    data?: { reason?: string; path?: string; exitCode?: number; output?: string };
}

export interface RpcNote {
    method: string;
    params: Record<string, unknown>;
}

export interface RpcReply {
    result?: unknown;
    error?: RpcErrorBody;
    notes: RpcNote[];
}

interface Waiter {
    notes: RpcNote[];
    resolve: (reply: RpcReply) => void;
}

export class AgentClient {
    readonly events: RpcNote[] = [];
    private readonly pending = new Map<string, Waiter>();
    private nextId = 0;

    private constructor(private readonly ws: WebSocket) {}

    static async connect(url: string): Promise<AgentClient> {
        const ws = new WebSocket(url);
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error('timed out waiting for the socket to open'));
            }, 5000);
            ws.addEventListener('open', () => {
                clearTimeout(timer);
                resolve();
            });
            ws.addEventListener('close', (event) => {
                clearTimeout(timer);
                reject(new Error(`socket closed ${String(event.code)} before open`));
            });
        });
        const client = new AgentClient(ws);
        ws.addEventListener('message', (event) => {
            client.onMessage(String(event.data));
        });
        return client;
    }

    call(method: string, params: unknown, timeoutMs = 5000): Promise<RpcReply> {
        this.nextId += 1;
        const id = String(this.nextId);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`timed out waiting for ${method}`));
            }, timeoutMs);
            this.pending.set(id, {
                notes: [],
                resolve: (reply) => {
                    clearTimeout(timer);
                    resolve(reply);
                },
            });
            this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
        });
    }

    close(): void {
        this.ws.close();
    }

    private onMessage(raw: string): void {
        const message = asRecord(parseJson(raw));
        const id = message.id;
        if (typeof id === 'string' && this.pending.has(id)) {
            const waiter = this.pending.get(id);
            this.pending.delete(id);
            if (waiter === undefined) return;
            waiter.resolve({
                result: message.result,
                error: asError(message.error),
                notes: waiter.notes,
            });
            return;
        }
        if (typeof message.method === 'string') {
            const params = asRecord(message.params);
            const note: RpcNote = { method: message.method, params };
            const requestId = params.id;
            if (typeof requestId === 'string' && this.pending.has(requestId)) {
                this.pending.get(requestId)?.notes.push(note);
                return;
            }
            this.events.push(note);
        }
    }
}

export function expectError(reply: RpcReply, code: number, reason?: string): RpcErrorBody {
    if (reply.error === undefined) {
        throw new Error(`expected error ${String(code)}, got result`);
    }
    if (reply.error.code !== code) {
        throw new Error(`expected code ${String(code)}, got ${String(reply.error.code)}`);
    }
    if (reason !== undefined && reply.error.data?.reason !== reason) {
        throw new Error(`expected reason ${reason}, got ${reply.error.data?.reason ?? 'none'}`);
    }
    return reply.error;
}

export async function closeCode(url: string): Promise<number> {
    const ws = new WebSocket(url);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error('timed out waiting for close'));
        }, 5000);
        ws.addEventListener('close', (event) => {
            clearTimeout(timer);
            resolve(event.code);
        });
    });
}

function parseJson(raw: string): unknown {
    try {
        return JSON.parse(raw) as unknown;
    } catch (error) {
        throw error instanceof Error ? error : new AgentError('internal', 'bad json');
    }
}

function asRecord(value: unknown): Record<string, unknown> {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return {};
}

function asError(value: unknown): RpcErrorBody | undefined {
    const record = asRecord(value);
    if (typeof record.code !== 'number' || typeof record.message !== 'string') return undefined;
    const data = asRecord(record.data);
    return {
        code: record.code,
        message: record.message,
        data: {
            reason: typeof data.reason === 'string' ? data.reason : undefined,
            path: typeof data.path === 'string' ? data.path : undefined,
            exitCode: typeof data.exitCode === 'number' ? data.exitCode : undefined,
            output: typeof data.output === 'string' ? data.output : undefined,
        },
    };
}
