import type { AgentNotificationMethod, AgentRequestMethod } from './agent';
import type { ManagerRoute } from './manager';

/**
 * Machine-readable index of `Provider` operations.
 * The narrative, callers and discrepancies live in docs/hive-sandbox/spec.md.
 */

export type ContractEndpoint = AgentRequestMethod | AgentNotificationMethod | ManagerRoute;

export type ContractOperation =
    | 'writeFile'
    | 'renameFile'
    | 'statFile'
    | 'deleteFiles'
    | 'listFiles'
    | 'readFile'
    | 'downloadFiles'
    | 'copyFiles'
    | 'createDirectory'
    | 'watchFiles'
    | 'createTerminal'
    | 'getTask'
    | 'runCommand'
    | 'runBackgroundCommand'
    | 'gitStatus'
    | 'createSession'
    | 'initialize'
    | 'setup'
    | 'reload'
    | 'reconnect'
    | 'ping'
    | 'createProject'
    | 'createProjectFromGit'
    | 'pauseProject'
    | 'stopProject'
    | 'listProjects'
    | 'destroy'
    | 'fork';

export type OperationScope = 'mvp' | 'later';

export type OperationSide = 'manager' | 'agent' | 'both' | 'provider-local';

export interface ProviderOperationMapping {
    operation: ContractOperation;
    scope: OperationScope;
    side: OperationSide;
    calls: readonly ContractEndpoint[];
    note: string;
}

/**
 * Shape `sandbox.list` actually reads. `ListProjectsOutput` in
 * `packages/code-provider/src/types.ts` declares no fields.
 */
export interface ProviderProjectListItem {
    id: string;
    name?: string;
    description?: string;
    createdAt?: string;
    updatedAt?: string;
}

export interface ProviderProjectList {
    projects: ProviderProjectListItem[];
}

export const PROVIDER_OPERATION_MAP = [
    {
        operation: 'writeFile',
        scope: 'mvp',
        side: 'agent',
        calls: ['fs.write'],
        note: 'sync-engine push, preload-script, publish/manager, local import',
    },
    {
        operation: 'renameFile',
        scope: 'mvp',
        side: 'agent',
        calls: ['fs.rename'],
        note: 'sync-engine local rename',
    },
    {
        operation: 'statFile',
        scope: 'mvp',
        side: 'agent',
        calls: ['fs.stat'],
        note: 'sync-engine watch handler, publish/manager',
    },
    {
        operation: 'deleteFiles',
        scope: 'mvp',
        side: 'agent',
        calls: ['fs.remove'],
        note: 'sync-engine local delete, publish/manager',
    },
    {
        operation: 'listFiles',
        scope: 'mvp',
        side: 'agent',
        calls: ['fs.list'],
        note: 'sync-engine walk, pages/helper, preload layout, publish/manager. Not recursive.',
    },
    {
        operation: 'readFile',
        scope: 'mvp',
        side: 'agent',
        calls: ['fs.read'],
        note: 'sync-engine initial pull reads one file at a time. Text or base64 binary.',
    },
    {
        operation: 'downloadFiles',
        scope: 'mvp',
        side: 'agent',
        calls: ['fs.archive', 'fs.archive.chunk'],
        note: 'Project breadcrumb zip. Initial sync does not call this; it walks list+read.',
    },
    {
        operation: 'copyFiles',
        scope: 'mvp',
        side: 'agent',
        calls: ['fs.copy'],
        note: 'Only publish/manager calls it. Publishing stays out of the product MVP.',
    },
    {
        operation: 'createDirectory',
        scope: 'mvp',
        side: 'agent',
        calls: ['fs.mkdir'],
        note: 'sync-engine and preload-script. Idempotent, creates parents.',
    },
    {
        operation: 'watchFiles',
        scope: 'mvp',
        side: 'agent',
        calls: ['fs.watch', 'fs.unwatch', 'fs.watch.event'],
        note: 'sync-engine. Provider maps rename to change with [old, new].',
    },
    {
        operation: 'createTerminal',
        scope: 'mvp',
        side: 'agent',
        calls: [
            'pty.create',
            'pty.open',
            'pty.write',
            'pty.resize',
            'pty.run',
            'pty.kill',
            'pty.output',
        ],
        note: 'terminal.ts. resize is extra: the abstract class has no resize, the UI probes for it.',
    },
    {
        operation: 'getTask',
        scope: 'mvp',
        side: 'agent',
        calls: ['task.get', 'task.open', 'task.run', 'task.restart', 'task.stop', 'task.output'],
        note: "Callers only pass id 'dev': restart, logs, and the server terminal panel.",
    },
    {
        operation: 'runCommand',
        scope: 'mvp',
        side: 'agent',
        calls: ['exec.run'],
        note: 'SessionManager ping and shell, GitManager, publish, and AI tools (AI is not tested).',
    },
    {
        operation: 'runBackgroundCommand',
        scope: 'mvp',
        side: 'agent',
        calls: ['exec.spawn', 'exec.open', 'exec.restart', 'exec.kill', 'exec.output'],
        note: 'No caller outside the provider classes. Still part of the Provider surface.',
    },
    {
        operation: 'gitStatus',
        scope: 'mvp',
        side: 'agent',
        calls: ['git.status'],
        note: 'GitManager.getStatus. Returns string paths. See the spec discrepancy on Object.keys.',
    },
    {
        operation: 'createSession',
        scope: 'mvp',
        side: 'manager',
        calls: ['POST /v1/sandboxes/:id/start'],
        note: 'sandbox.start. Returns HiveSandboxSession, not a CodeSandbox browser session.',
    },
    {
        operation: 'initialize',
        scope: 'mvp',
        side: 'both',
        calls: ['POST /v1/sandboxes/:id/start'],
        note: 'Server path resumes via start. Browser path opens the agent WebSocket with the session.',
    },
    {
        operation: 'setup',
        scope: 'mvp',
        side: 'agent',
        calls: ['task.setup'],
        note: 'RPC caller is local import only. The agent also runs setup on boot if node_modules is missing.',
    },
    {
        operation: 'reload',
        scope: 'mvp',
        side: 'agent',
        calls: ['task.restart'],
        note: "No app caller. Same effect as getTask('dev').restart, which the UI does use.",
    },
    {
        operation: 'reconnect',
        scope: 'mvp',
        side: 'provider-local',
        calls: [],
        note: 'SessionManager.reconnect. CodeSandbox method is empty. Hive reopens the WebSocket.',
    },
    {
        operation: 'ping',
        scope: 'mvp',
        side: 'agent',
        calls: ['ping'],
        note: 'Provider.ping has no caller. SessionManager.ping uses runCommand echo instead.',
    },
    {
        operation: 'createProject',
        scope: 'mvp',
        side: 'manager',
        calls: ['POST /v1/sandboxes'],
        note: 'sandbox.create, and also the fork call sites, which pass an existing id as the template.',
    },
    {
        operation: 'createProjectFromGit',
        scope: 'later',
        side: 'manager',
        calls: ['POST /v1/sandboxes/from-git'],
        note: 'sandbox.createFromGitHub. MVP responds 501 not_implemented.',
    },
    {
        operation: 'pauseProject',
        scope: 'mvp',
        side: 'manager',
        calls: ['POST /v1/sandboxes/:id/sleep'],
        note: 'sandbox.hibernate. docker stop, record kept. No UI caller found.',
    },
    {
        operation: 'stopProject',
        scope: 'mvp',
        side: 'manager',
        calls: ['DELETE /v1/sandboxes/:id'],
        note: 'sandbox.delete. Removes the container and the manager record, keeps the host folder.',
    },
    {
        operation: 'listProjects',
        scope: 'mvp',
        side: 'manager',
        calls: ['GET /v1/sandboxes'],
        note: 'sandbox.list. Provider must return { projects } even though the abstract type is empty.',
    },
    {
        operation: 'destroy',
        scope: 'mvp',
        side: 'provider-local',
        calls: [],
        note: 'Closes the WebSocket and watchers. Does not sleep or delete the sandbox.',
    },
    {
        operation: 'fork',
        scope: 'later',
        side: 'manager',
        calls: ['POST /v1/sandboxes/:id/fork'],
        note: 'Not a Provider method. Today fork is createProject(template = source id). MVP returns 501.',
    },
] as const satisfies readonly ProviderOperationMapping[];

type MappedOperation = (typeof PROVIDER_OPERATION_MAP)[number]['operation'];
type MissingOperation = Exclude<ContractOperation, MappedOperation>;
type ExtraOperation = Exclude<MappedOperation, ContractOperation>;

type AssertTrue<T extends true> = T;

export type ProviderMapIsComplete = AssertTrue<
    [MissingOperation] extends [never] ? ([ExtraOperation] extends [never] ? true : false) : false
>;
