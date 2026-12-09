import type { MethodContext, MethodHandler, RpcRouter } from './rpc';
import type { SandboxRuntime } from './runtime';
import { createRouter } from './rpc';
import { createAgentRouter } from './runtime';

export { activitySignature, ActivityReporter } from './activity';
export { FORBIDDEN_LISTEN_PORTS, loadConfigFromEnv, resolveConfig } from './config';
export type { AgentConfig, AgentConfigInput } from './config';
export { AgentError } from './errors';
export { isExcluded, isInsideRoot, normalizeRelative, Workspace } from './paths';
export { createRouter };
export type { MethodContext, MethodHandler, RpcRouter };

/** File methods, ping, commands, the dev task, the terminal, and git status. */
export function createDefaultRouter(runtime: SandboxRuntime): RpcRouter {
    return createAgentRouter(runtime);
}

export { startAgent } from './server';
export type { PreviewHandler, RunningAgent, StartAgentOptions } from './server';
export { signSessionToken, verifySessionToken } from './session';
export { diffSnapshots } from './watch';
export type { Snap, WatchDiff } from './watch';
