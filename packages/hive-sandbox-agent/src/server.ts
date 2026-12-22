import type { AgentStatusResponse, WsCloseCode } from '@onlook/hive-sandbox-contract';
import { HIVE_SANDBOX_DEFAULTS, JSONRPC_VERSION } from '@onlook/hive-sandbox-contract';

import type { AgentConfig, AgentConfigInput } from './config';
import type { PreviewSocketData } from './preview';
import type { OutboundMessage, RpcRouter } from './rpc';
import { ActivityReporter, disabledActivity } from './activity';
import { FORBIDDEN_LISTEN_PORTS, resolveConfig } from './config';
import { AgentError } from './errors';
import { removeStaleHiveTemps } from './files';
import { Workspace } from './paths';
import { PreviewBridge, proxyPreview } from './preview';
import { createAgentRouter, SandboxRuntime } from './runtime';
import { readPresentedCredentials, verifySessionToken } from './session';
import { WatchHub } from './watch';

export type PreviewHandler = (req: Request) => Response | Promise<Response>;

export interface StartAgentOptions {
    config: AgentConfigInput;
    /** Replaces the preview gateway. Tests use this; the container does not. */
    preview?: PreviewHandler;
    /** Replaces the default router. The dev task still starts when configured. */
    router?: RpcRouter;
}

export interface RunningAgent {
    port: number;
    host: string;
    config: AgentConfig;
    stop: () => Promise<void>;
}

interface RejectedSocket {
    role: 'rejected';
    ok: false;
    closeCode: WsCloseCode;
    message: string;
}

interface AcceptedSocket {
    role: 'agent';
    ok: true;
    id: string;
    queue: Promise<void>;
    sendQueue: Promise<void>;
    queuedBytes: number;
    counted: boolean;
    closed: boolean;
    drain: (() => void) | null;
}

/** Bun drops websocket frames once about 16 MB is buffered. Stay far below that. */
const SEND_HIGH_WATER = 1024 * 1024;
/** Memory a waiting request takes besides its text, so many tiny ones are bounded too. */
const QUEUED_REQUEST_OVERHEAD = 1024;

type SocketData = RejectedSocket | AcceptedSocket | PreviewSocketData;

/**
 * WebSocket JSON-RPC on `/_agent`, and the preview gateway on every other path.
 * The gateway proxies HTTP and the HMR WebSocket to `next dev`. `/_agent` is
 * the agent socket. A request whose host is not `SANDBOX_PREVIEW_HOST` is 421.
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
    const runtime = new SandboxRuntime(workspace, config);
    const router = options.router ?? createAgentRouter(runtime);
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

    const release = (socketId: string): void => {
        watches.closeSocket(socketId);
        runtime.detach(socketId);
    };

    const server = Bun.serve<SocketData>({
        port: config.port,
        hostname: config.listenHost,
        // Off. By default a request is dropped after 10 s without a byte, and
        // the first compile of a page can take longer than that.
        idleTimeout: 0,
        fetch: (req, bunServer) => {
            let url: URL;
            try {
                url = new URL(req.url);
            } catch {
                return text('Bad Request', 400);
            }
            let allowed = false;
            try {
                // Bun joins repeated Host headers into one value. Stripping the
                // port first can hide the comma when only the first host has one
                // (`a.example:13500, b.example`), and the proxy then throws 500.
                const rawHost = req.headers.get('host') ?? '';
                if (rawHost.includes(',') || rawHost.includes('\n') || rawHost.includes('\0')) {
                    return text('Bad Request', 400);
                }
                allowed = hostAllowed(req, config.previewHost);
            } catch {
                return text('Bad Request', 400);
            }
            if (!allowed) {
                return text('Misdirected Request', 421);
            }
            if (url.pathname === HIVE_SANDBOX_DEFAULTS.agentPath) {
                const data = authenticate(url, req.headers.get('authorization'), config, () => {
                    socketSeq += 1;
                    return `s${String(socketSeq)}`;
                });
                const upgraded = bunServer.upgrade(req, { data });
                if (upgraded) return undefined;
                // For the manager. Unlike a socket this does not count as activity.
                if (req.method === 'GET' && data.ok) {
                    const status: AgentStatusResponse = {
                        dev: {
                            taskId: HIVE_SANDBOX_DEFAULTS.devTaskId,
                            state: runtime.task.info().state,
                            port: config.devPort,
                        },
                    };
                    return Response.json(status);
                }
                return text('Upgrade Required', 426);
            }
            if (options.preview) return options.preview(req);
            return proxyPreview(req, url, config.devPort, (data) => {
                const upgraded = bunServer.upgrade(req, { data });
                return upgraded;
            });
        },
        websocket: {
            maxPayloadLength: config.maxMessageBytes,
            open(ws) {
                if (ws.data.role === 'rejected') {
                    const rejected = ws.data;
                    queueMicrotask(() => {
                        ws.close(rejected.closeCode, rejected.message);
                    });
                    return;
                }
                if (ws.data.role === 'preview') {
                    const bridge = new PreviewBridge(ws, ws.data);
                    ws.data.bridge = bridge;
                    bridge.start();
                    return;
                }
                ws.data.counted = true;
                bump(1);
            },
            async message(ws, message) {
                if (ws.data.role === 'rejected') return;
                if (ws.data.role === 'preview') {
                    if (typeof message === 'string' || Buffer.isBuffer(message)) {
                        ws.data.bridge?.fromClient(message);
                    }
                    return;
                }
                const state = ws.data;
                if (typeof message !== 'string') {
                    await sendFrame(ws, state, {
                        jsonrpc: JSONRPC_VERSION,
                        id: null,
                        error: { code: -32600, message: 'Invalid Request' },
                    });
                    return;
                }
                const size = Buffer.byteLength(message, 'utf8');
                if (size > config.maxMessageBytes) {
                    ws.close(1009, 'Message too big');
                    return;
                }
                // The editor sends every file of a project at once, so the limit
                // is on memory, not on the number of requests. There is room for
                // two messages of the largest size.
                const cost = size + QUEUED_REQUEST_OVERHEAD;
                const room = 2 * (config.maxMessageBytes + QUEUED_REQUEST_OVERHEAD);
                if (state.queuedBytes + cost > room) {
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
                state.queuedBytes += cost;
                const started = state.queue.then(() =>
                    router.start(message, {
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
                    }),
                );
                const done = started
                    .then(({ reply }) => reply)
                    .then((response) => sendFrame(ws, state, response))
                    .finally(() => {
                        state.queuedBytes -= cost;
                        // The request may have waited until after the connection
                        // closed, and then opened a terminal or a watch for it.
                        if (state.closed) release(state.id);
                    });
                // Requests start in the order they came. The next one waits until
                // this one is done, unless this one can take long.
                state.queue = started
                    .then(({ slow }) => (slow ? undefined : done))
                    .then(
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
                if (ws.data.role === 'preview') {
                    ws.data.bridge?.onDrain();
                    return;
                }
                if (ws.data.role !== 'agent') return;
                const resume = ws.data.drain;
                ws.data.drain = null;
                resume?.();
            },
            close(ws) {
                if (ws.data.role === 'preview') {
                    ws.data.closed = true;
                    ws.data.bridge?.stop();
                    return;
                }
                if (ws.data.role !== 'agent') return;
                ws.data.closed = true;
                const resume = ws.data.drain;
                ws.data.drain = null;
                resume?.();
                if (!ws.data.counted) return;
                release(ws.data.id);
                bump(-1);
            },
        },
    });

    const port = server.port;
    if (port === undefined || FORBIDDEN_LISTEN_PORTS.has(port)) {
        releaseServer(server);
        throw new Error(`Refusing to listen on port ${String(port)}`);
    }

    if (port === config.devPort) {
        releaseServer(server);
        throw new Error('Gateway port collided with the dev port');
    }

    runtime.boot();
    activity.note(sockets);

    return {
        port,
        host: config.listenHost,
        config,
        stop: async () => {
            await runtime.shutdown();
            watches.closeAll();
            activity.stop();
            releaseServer(server);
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
    if (!presented.ok) return { role: 'rejected', ...presented };
    const checked = verifySessionToken(presented.token, {
        secret: current.sessionSecret,
        sandboxId: current.sandboxId,
        nowSeconds: Math.floor(current.now().getTime() / 1000),
        skewSeconds: current.sessionClockSkewSeconds,
    });
    if (!checked.ok) return { role: 'rejected', ...checked };
    return {
        role: 'agent',
        ok: true,
        id: nextSocketId(),
        queue: Promise.resolve(),
        sendQueue: Promise.resolve(),
        queuedBytes: 0,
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
    // Null means the check is off (unit tests). An empty configured host matches
    // nothing: failing open would publish the preview on every name.
    if (previewHost === null) return true;
    if (previewHost === '') return false;
    const host = requestHostname(req);
    if (host === '') return false;
    return host.toLowerCase() === previewHost.toLowerCase();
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
