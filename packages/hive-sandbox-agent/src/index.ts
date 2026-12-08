import type { MethodContext, MethodHandler, RpcRouter } from './rpc';
import { registerFileMethods } from './methods';
import { createRouter, LATER_METHODS } from './rpc';

export { activitySignature, ActivityReporter } from './activity';
export { FORBIDDEN_LISTEN_PORTS, loadConfigFromEnv, resolveConfig } from './config';
export type { AgentConfig, AgentConfigInput } from './config';
export { AgentError } from './errors';
export { isExcluded, isInsideRoot, normalizeRelative, Workspace } from './paths';
export { LATER_METHODS, createRouter };
export type { MethodContext, MethodHandler, RpcRouter };

/** File methods, ping, and not_implemented stubs for commands, dev, and the terminal. */
export function createDefaultRouter(): RpcRouter {
    return createRouter(registerFileMethods);
}

export { startAgent } from './server';
export type { PreviewHandler, RunningAgent, StartAgentOptions } from './server';
export { signSessionToken, verifySessionToken } from './session';
export { diffSnapshots } from './watch';
export type { Snap, WatchDiff } from './watch';
