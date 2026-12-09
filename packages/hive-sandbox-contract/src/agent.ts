import type { AgentErrorObject } from './errors';

export const JSONRPC_VERSION = '2.0' as const;

export type FileKind = 'file' | 'directory';

export interface FsTextFile {
    path: string;
    type: 'text';
    content: string;
}

export interface FsBinaryFile {
    path: string;
    type: 'binary';
    encoding: 'base64';
    content: string;
}

export type FsFileContent = FsTextFile | FsBinaryFile;

export type FsWriteParams =
    | {
          path: string;
          type: 'text';
          content: string;
          /** Omitted means true, matching the CodeSandbox wrapper that always writes. */
          overwrite?: boolean;
      }
    | {
          path: string;
          type: 'binary';
          encoding: 'base64';
          content: string;
          /** Omitted means true, matching the CodeSandbox wrapper that always writes. */
          overwrite?: boolean;
      };

export interface FsOkResult {
    ok: true;
}

export interface FsStatParams {
    path: string;
}

/** Timestamps are Unix epoch milliseconds, matching `StatFileOutput`. */
export interface FsStatResult {
    type: FileKind;
    isSymlink: boolean;
    size: number;
    mtime: number;
    ctime: number;
    atime: number;
}

export interface FsListParams {
    path: string;
}

export interface FsListEntry {
    name: string;
    type: FileKind;
    isSymlink: boolean;
}

export interface FsListResult {
    files: FsListEntry[];
}

export interface FsPathParams {
    path: string;
}

export interface FsRenameParams {
    oldPath: string;
    newPath: string;
}

export interface FsCopyParams {
    sourcePath: string;
    targetPath: string;
    recursive?: boolean;
    overwrite?: boolean;
}

export interface FsRemoveParams {
    path: string;
    recursive?: boolean;
}

export interface FsArchiveParams {
    path: string;
    excludes?: string[];
}

export interface FsArchiveResult {
    transferId: string;
    format: 'tar';
    encoding: 'gzip';
    byteLength: number;
    sha256: string;
    chunkCount: number;
}

export interface FsArchiveChunkParams {
    /** JSON-RPC id of the `fs.archive` request. */
    id: string;
    transferId: string;
    index: number;
    /** Base64 of the next gzip byte range. Decoded size is at most `archiveChunkBytes`. */
    data: string;
}

export interface FsWatchParams {
    path: string;
    recursive?: boolean;
    /**
     * Extra names to hide. `node_modules` and `.next` are always hidden,
     * even when this list is omitted. `fs.list` does not apply that floor.
     */
    excludes?: string[];
}

export interface FsWatchResult {
    watchId: string;
}

export type FsWatchEventParams =
    | {
          watchId: string;
          type: 'add' | 'change' | 'remove';
          paths: string[];
      }
    | {
          watchId: string;
          type: 'rename';
          paths: [string, string];
      };

export interface FsUnwatchParams {
    watchId: string;
}

export interface ExecRunParams {
    /** Shell string, passed to `sh -lc`. Not an argv array. */
    command: string;
    cwd?: string;
    timeoutMs?: number;
}

export interface ExecRunResult {
    output: string;
    exitCode: number;
}

export interface ExecSpawnParams {
    command: string;
    name?: string;
    cwd?: string;
}

export interface ExecProcessResult {
    processId: string;
    command: string;
    name?: string;
}

export interface ExecProcessParams {
    processId: string;
}

export interface ExecOpenResult {
    output: string;
}

export interface ExecOutputParams {
    processId: string;
    data: string;
}

export type TaskId = string;

export interface TaskGetParams {
    id: TaskId;
}

/** Shared with `DevTaskState`. `starting` covers `bun install` and dev boot before the port listens. */
export type TaskState = 'idle' | 'starting' | 'running' | 'stopped' | 'error';

export interface TaskInfo {
    id: string;
    name: string;
    command: string;
    state: TaskState;
}

export interface TaskOpenResult {
    output: string;
}

export interface TaskSetupResult {
    output: string;
    exitCode: number;
}

export interface PtyCreateParams {
    cols?: number;
    rows?: number;
}

export interface PtyCreateResult {
    id: string;
    name: string;
}

export interface PtyOpenParams {
    id: string;
    cols?: number;
    rows?: number;
}

export interface PtyOpenResult {
    output: string;
}

export interface PtyWriteParams {
    id: string;
    data: string;
    cols?: number;
    rows?: number;
}

export interface PtyResizeParams {
    id: string;
    cols: number;
    rows: number;
}

export interface PtyRunParams {
    id: string;
    data: string;
    cols?: number;
    rows?: number;
}

export interface PtySessionParams {
    id: string;
}

export interface PtyOutputParams {
    id: string;
    data: string;
}

/** Sent when the shell exits, including after `pty.kill`. The slot is then free. */
export interface PtyExitParams {
    id: string;
    /** Process status. A signal death is 128 plus the signal number. */
    exitCode: number;
}

export interface GitStatusResult {
    /** Workspace-relative paths. Empty when the folder has no `.git`. */
    changedFiles: string[];
}

export interface PingResult {
    pong: true;
}

export type EmptyParams = Record<string, never>;

export interface AgentMethodMap {
    'fs.read': { params: FsPathParams; result: FsFileContent };
    'fs.write': { params: FsWriteParams; result: FsOkResult };
    'fs.stat': { params: FsStatParams; result: FsStatResult };
    'fs.list': { params: FsListParams; result: FsListResult };
    'fs.rename': { params: FsRenameParams; result: FsOkResult };
    'fs.copy': { params: FsCopyParams; result: FsOkResult };
    'fs.remove': { params: FsRemoveParams; result: FsOkResult };
    'fs.mkdir': { params: FsPathParams; result: FsOkResult };
    'fs.archive': { params: FsArchiveParams; result: FsArchiveResult };
    'fs.watch': { params: FsWatchParams; result: FsWatchResult };
    'fs.unwatch': { params: FsUnwatchParams; result: FsOkResult };
    'exec.run': { params: ExecRunParams; result: ExecRunResult };
    'exec.spawn': { params: ExecSpawnParams; result: ExecProcessResult };
    'exec.open': { params: ExecProcessParams; result: ExecOpenResult };
    'exec.restart': { params: ExecProcessParams; result: FsOkResult };
    'exec.kill': { params: ExecProcessParams; result: FsOkResult };
    'task.get': { params: TaskGetParams; result: TaskInfo };
    'task.open': { params: TaskGetParams; result: TaskOpenResult };
    'task.run': { params: TaskGetParams; result: FsOkResult };
    'task.restart': { params: TaskGetParams; result: FsOkResult };
    'task.stop': { params: TaskGetParams; result: FsOkResult };
    'task.setup': { params: EmptyParams; result: TaskSetupResult };
    'pty.create': { params: PtyCreateParams; result: PtyCreateResult };
    'pty.open': { params: PtyOpenParams; result: PtyOpenResult };
    'pty.write': { params: PtyWriteParams; result: FsOkResult };
    'pty.resize': { params: PtyResizeParams; result: FsOkResult };
    'pty.run': { params: PtyRunParams; result: FsOkResult };
    'pty.kill': { params: PtySessionParams; result: FsOkResult };
    'git.status': { params: EmptyParams; result: GitStatusResult };
    ping: { params: EmptyParams; result: PingResult };
}

export type AgentRequestMethod = keyof AgentMethodMap;

export interface AgentNotificationMap {
    'fs.archive.chunk': FsArchiveChunkParams;
    'fs.watch.event': FsWatchEventParams;
    'exec.output': ExecOutputParams;
    'task.output': { id: string; data: string };
    'pty.output': PtyOutputParams;
    'pty.exit': PtyExitParams;
}

export type AgentNotificationMethod = keyof AgentNotificationMap;

export type AgentRequest<M extends AgentRequestMethod = AgentRequestMethod> = {
    [K in M]: {
        jsonrpc: typeof JSONRPC_VERSION;
        id: string;
        method: K;
        params: AgentMethodMap[K]['params'];
    };
}[M];

export type AgentSuccess<M extends AgentRequestMethod = AgentRequestMethod> = {
    [K in M]: {
        jsonrpc: typeof JSONRPC_VERSION;
        id: string;
        result: AgentMethodMap[K]['result'];
    };
}[M];

export interface AgentFailure {
    jsonrpc: typeof JSONRPC_VERSION;
    id: string | null;
    error: AgentErrorObject;
}

export type AgentNotification = {
    [K in AgentNotificationMethod]: {
        jsonrpc: typeof JSONRPC_VERSION;
        method: K;
        params: AgentNotificationMap[K];
    };
}[AgentNotificationMethod];

export type AgentServerMessage = AgentSuccess | AgentFailure | AgentNotification;
