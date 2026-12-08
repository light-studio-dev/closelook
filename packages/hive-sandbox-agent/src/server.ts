import type { WsCloseCode } from '@onlook/hive-sandbox-contract';
import { HIVE_SANDBOX_DEFAULTS, JSONRPC_VERSION } from '@onlook/hive-sandbox-contract';

import type { AgentConfig, AgentConfigInput } from './config';
import type { OutboundMessage, RpcRouter } from './rpc';
import { ActivityReporter, disabledActivity } from './activity';
import { FORBIDDEN_LISTEN_PORTS, resolveConfig } from './config';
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
    counted: boolean;
}

type SocketData = RejectedSocket | AcceptedSocket;

/**
 * WebSocket JSON-RPC on `/_agent`. The preview gateway (host routing to
 * `next dev`) is a T5 hook: `preview` handles every path except `/_agent`.
 */
export async function startAgent(options: StartAgentOptions): Promise<RunningAgent> {
    const config = resolveConfig(options.config);
    const workspace = await Workspace.open(config.workspaceDir);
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
            message(ws, message) {
                if (!ws.data.ok) return;
                if (typeof message !== 'string') {
                    ws.data.queue = ws.data.queue.then(() => {
                        send(ws, {
                            jsonrpc: JSONRPC_VERSION,
                            id: null,
                            error: {
                                code: -32600,
                                message: 'Invalid Request',
                            },
                        });
                    });
                    return;
                }
                if (Buffer.byteLength(message, 'utf8') > config.maxMessageBytes) {
                    ws.close(1009, 'Message too big');
                    return;
                }
                const state = ws.data;
                state.queue = state.queue.then(async () => {
                    const response = await router.handle(message, {
                        workspace,
                        watches,
                        socketId: state.id,
                        config,
                        notify: (method, params) => {
                            send(ws, { jsonrpc: JSONRPC_VERSION, method, params });
                        },
                    });
                    send(ws, response);
                });
            },
            close(ws) {
                if (!ws.data.ok || !ws.data.counted) return;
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
    return { ok: true, id: nextSocketId(), queue: Promise.resolve(), counted: false };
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

function send(ws: { send: (data: string) => void }, message: OutboundMessage): void {
    try {
        ws.send(JSON.stringify(message));
    } catch (error) {
        console.error('hive-sandbox-agent: failed to send', error);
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
