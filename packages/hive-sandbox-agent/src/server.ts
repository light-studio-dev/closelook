import type { WsCloseCode } from '@onlook/hive-sandbox-contract';
import { HIVE_SANDBOX_DEFAULTS, JSONRPC_VERSION } from '@onlook/hive-sandbox-contract';

import type { AgentConfig, AgentConfigInput } from './config';
import type { OutboundMessage, RpcRouter } from './rpc';
import { ActivityReporter, disabledActivity } from './activity';
import { FORBIDDEN_LISTEN_PORTS, resolveConfig } from './config';
import { AgentError } from './errors';
import { removeStaleHiveTemps } from './files';
import { registerFileMethods } from './methods';
import { Workspace } from './paths';
import { createRouter } from './rpc';
import { readPresentedCredentials, verifySessionToken } from './session';
import { WatchHub } from './watch';

export type PreviewHandler = (req: Request) => Response | Promise<Response>;

export interface StartAgentOptions {
    config: AgentConfigInput;
    /** T5 installs the preview reverse proxy. Without it, other paths are 404. */
    preview?: PreviewHandler;
    /** Pass a router to replace the command, dev, and terminal stubs. */
    router?: RpcRouter;
}

export interface RunningAgent {
    port: number;
    host: string;
    config: AgentConfig;
    stop: () => Promise<void>;
}

interface RejectedSocket {
    ok: false;
    closeCode: WsCloseCode;
    message: string;
}

interface AcceptedSocket {
    ok: true;
    id: string;
    queue: Promise<void>;
    sendQueue: Promise<void>;
    queueDepth: number;
    counted: boolean;
    closed: boolean;
    drain: (() => void) | null;
}

/** Bun drops websocket frames once about 16 MB is buffered. Stay far below that. */
const SEND_HIGH_WATER = 1024 * 1024;
const MAX_QUEUED_REQUESTS = 16;

type SocketData = RejectedSocket | AcceptedSocket;

/**
 * WebSocket JSON-RPC on `/_agent`. The preview gateway (host routing to
 * `next dev`) is a T5 hook: `preview` handles every path except `/_agent`.
 */
export async function startAgent(options: StartAgentOptions): Promise<RunningAgent> {
    const config = resolveConfig(options.config);
    const workspace = await Workspace.open(config.workspaceDir);
    await removeStaleHiveTemps(workspace.root);
    const watches = new WatchHub({
        workspace,
        polling: config.watchPolling,
        pollMs: config.watchPollMs,
        native: config.watchNative,
    });
    const router = options.router ?? createRouter(registerFileMethods);
    const activity =
        config.managerInternalUrl === null
            ? disabledActivity
            : new ActivityReporter({
                  sandboxId: config.sandboxId,
                  secret: config.sessionSecret,
                  managerInternalUrl: config.managerInternalUrl,
                  intervalSeconds: config.activityIntervalSeconds,
                  now: config.now,
              });

    let sockets = 0;
    let socketSeq = 0;
    const bump = (delta: number): void => {
        sockets += delta;
        activity.note(sockets);
    };

    if (config.port !== 0 && FORBIDDEN_LISTEN_PORTS.has(config.port)) {
        throw new Error(`Refusing to listen on port ${String(config.port)}`);
    }

    const server = Bun.serve<SocketData>({
        port: config.port,
        hostname: config.listenHost,
        fetch: (req, bunServer) => {
            const url = new URL(req.url);
            if (!hostAllowed(req, config.previewHost)) {
                return text('Misdirected Request', 421);
            }
            if (url.pathname === HIVE_SANDBOX_DEFAULTS.agentPath) {
                const data = authenticate(url, req.headers.get('authorization'), config, () => {
                    socketSeq += 1;
                    return `s${String(socketSeq)}`;
                });
                const upgraded = bunServer.upgrade(req, { data });
                if (upgraded) return undefined;
                return text('Upgrade Required', 426);
            }
            if (options.preview) return options.preview(req);
            return text('Not Found', 404);
        },
        websocket: {
            maxPayloadLength: config.maxMessageBytes,
            open(ws) {
                if (!ws.data.ok) {
                    const rejected = ws.data;
                    queueMicrotask(() => {
                        ws.close(rejected.closeCode, rejected.message);
                    });
                    return;
                }
                ws.data.counted = true;
                bump(1);
            },
            async message(ws, message) {
                if (!ws.data.ok) return;
                const state = ws.data;
                if (typeof message !== 'string') {
                    await sendFrame(ws, state, {
                        jsonrpc: JSONRPC_VERSION,
                        id: null,
                        error: { code: -32600, message: 'Invalid Request' },
                    });
                    return;
                }
                if (Buffer.byteLength(message, 'utf8') > config.maxMessageBytes) {
                    ws.close(1009, 'Message too big');
                    return;
                }
                if (state.queueDepth >= MAX_QUEUED_REQUESTS) {
                    await sendFrame(ws, state, {
                        jsonrpc: JSONRPC_VERSION,
                        id: requestId(message),
                        error: {
                            code: -32603,
                            message: 'Too many queued requests',
                            data: { reason: 'internal' },
                        },
                    });
                    return;
                }
                state.queueDepth += 1;
                const done = state.queue.then(async () => {
                    try {
                        const response = await router.handle(message, {
                            workspace,
                            watches,
                            socketId: state.id,
                            config,
                            notify: async (method, params) => {
                                await sendFrame(ws, state, {
                                    jsonrpc: JSONRPC_VERSION,
                                    method,
                                    params,
                                });
                            },
                        });
                        await sendFrame(ws, state, response);
                    } finally {
                        state.queueDepth -= 1;
                    }
                });
                state.queue = done.then(
                    () => undefined,
                    () => undefined,
                );
                try {
                    await done;
                } catch (error) {
                    if (state.closed || isClientDisconnect(error)) {
                        console.error('hive-sandbox-agent: client disconnected during a request');
                        return;
                    }
                    console.error('hive-sandbox-agent: request failed', error);
                    try {
                        ws.close(1011, 'Send failed');
                    } catch {
                        /* already closed */
                    }
                }
            },
            drain(ws) {
                if (!ws.data.ok) return;
                const resume = ws.data.drain;
                ws.data.drain = null;
                resume?.();
            },
            close(ws) {
                if (!ws.data.ok) return;
                ws.data.closed = true;
                const resume = ws.data.drain;
                ws.data.drain = null;
                resume?.();
                if (!ws.data.counted) return;
                watches.closeSocket(ws.data.id);
                bump(-1);
            },
        },
    });

    const port = server.port;
    if (port === undefined || FORBIDDEN_LISTEN_PORTS.has(port)) {
        releaseServer(server);
        throw new Error(`Refusing to listen on port ${String(port)}`);
    }

    activity.note(sockets);

    return {
        port,
        host: config.listenHost,
        config,
        stop: () => {
            watches.closeAll();
            activity.stop();
            releaseServer(server);
            return Promise.resolve();
        },
    };
}

function authenticate(
    url: URL,
    authorization: string | null,
    current: AgentConfig,
    nextSocketId: () => string,
): SocketData {
    const presented = readPresentedCredentials(url, authorization);
    if (!presented.ok) return presented;
    const checked = verifySessionToken(presented.token, {
        secret: current.sessionSecret,
        sandboxId: current.sandboxId,
        nowSeconds: Math.floor(current.now().getTime() / 1000),
        skewSeconds: current.sessionClockSkewSeconds,
    });
    if (!checked.ok) return checked;
    return {
        ok: true,
        id: nextSocketId(),
        queue: Promise.resolve(),
        sendQueue: Promise.resolve(),
        queueDepth: 0,
        counted: false,
        closed: false,
        drain: null,
    };
}

function releaseServer(server: {
    unref: () => void;
    stop: (close?: boolean) => Promise<void>;
}): void {
    // Server-side ws.close() does not drop pendingWebSockets on Bun 1.3.1,
    // so stop() never resolves. unref() is what lets the process exit.
    server.unref();
    void server.stop(true).catch(() => {
        /* already stopping */
    });
}

interface SocketSink {
    send(data: string): number;
    getBufferedAmount(): number;
}

/**
 * Bun's send() returns 0 when the frame is dropped, a negative value when it
 * was queued under backpressure, and a positive value when it was written.
 * Wait until the buffer is back under the high-water mark before continuing.
 */
function sendFrame(ws: SocketSink, state: AcceptedSocket, message: OutboundMessage): Promise<void> {
    const run = state.sendQueue.then(() => writeFrame(ws, state, message));
    state.sendQueue = run.then(
        () => undefined,
        () => undefined,
    );
    return run;
}

async function writeFrame(
    ws: SocketSink,
    state: AcceptedSocket,
    message: OutboundMessage,
): Promise<void> {
    if (state.closed) throw new AgentError('internal', 'WebSocket closed');
    await waitForBuffer(ws, state, SEND_HIGH_WATER);
    const status = ws.send(JSON.stringify(message));
    if (status === 0) throw new AgentError('internal', 'WebSocket dropped a message');
    if (status < 0 || ws.getBufferedAmount() > SEND_HIGH_WATER) {
        await waitForBuffer(ws, state, SEND_HIGH_WATER);
    }
}

function waitForBuffer(ws: SocketSink, state: AcceptedSocket, limit: number): Promise<void> {
    if (state.closed) return Promise.reject(new AgentError('internal', 'WebSocket closed'));
    if (ws.getBufferedAmount() <= limit) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const handles: {
            timer?: ReturnType<typeof setInterval>;
            timeout?: ReturnType<typeof setTimeout>;
        } = {};
        const finish = (error?: AgentError) => {
            if (handles.timer !== undefined) clearInterval(handles.timer);
            if (handles.timeout !== undefined) clearTimeout(handles.timeout);
            if (state.drain === onDrain) state.drain = null;
            if (error === undefined) resolve();
            else reject(error);
        };
        const onDrain = () => {
            if (state.closed) finish(new AgentError('internal', 'WebSocket closed'));
            else if (ws.getBufferedAmount() <= limit) finish();
        };
        handles.timer = setInterval(() => {
            if (state.closed) finish(new AgentError('internal', 'WebSocket closed'));
            else if (ws.getBufferedAmount() <= limit) finish();
        }, 10);
        handles.timeout = setTimeout(() => {
            finish(new AgentError('internal', 'WebSocket send timed out'));
        }, 30_000);
        state.drain = onDrain;
    });
}

function isClientDisconnect(error: unknown): boolean {
    if (error instanceof AgentError && error.message === 'WebSocket closed') return true;
    if (typeof error === 'object' && error !== null && 'code' in error) {
        const code = error.code;
        return code === 'ECONNRESET' || code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED';
    }
    return false;
}

function requestId(raw: string): string | null {
    try {
        const value: unknown = JSON.parse(raw) as unknown;
        if (typeof value !== 'object' || value === null || !('id' in value)) return null;
        return typeof value.id === 'string' ? value.id : null;
    } catch {
        return null;
    }
}

function hostAllowed(req: Request, previewHost: string | null): boolean {
    if (previewHost === null || previewHost === '') return true;
    return requestHostname(req).toLowerCase() === previewHost.toLowerCase();
}

function requestHostname(req: Request): string {
    const host = req.headers.get('host') ?? '';
    if (host.startsWith('[')) {
        const end = host.indexOf(']');
        return end === -1 ? host : host.slice(1, end);
    }
    const colon = host.lastIndexOf(':');
    if (colon === -1) return host;
    return host.slice(0, colon);
}

function text(body: string, status: number): Response {
    return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
