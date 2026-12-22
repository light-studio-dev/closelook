import type { AgentConfig } from './config';
import type { Workspace } from './paths';
import type { MethodContext, RpcRouter } from './rpc';
import { DevTask, requireDevId } from './dev-task';
import { AgentError } from './errors';
import { ExecHub } from './exec-hub';
import { gitStatus } from './git-status';
import { JobLimit } from './job-limit';
import { registerFileMethods } from './methods';
import { PtyHub } from './pty-hub';
import {
    createRouter,
    optionalInteger,
    optionalString,
    requiredString,
    requireObject,
} from './rpc';

const MAX_DIMENSION = 1000;
/** `exec.run` and `git.status` that run at once. More of them wait for their turn. */
const MAX_COMMANDS = 16;

export class SandboxRuntime {
    readonly exec: ExecHub;
    readonly task: DevTask;
    readonly pty: PtyHub;
    private readonly commands = new JobLimit(MAX_COMMANDS);

    constructor(
        private readonly workspace: Workspace,
        private readonly config: AgentConfig,
    ) {
        this.exec = new ExecHub(workspace, config);
        this.task = new DevTask(workspace, config);
        this.pty = new PtyHub(workspace, config);
    }

    bind(router: RpcRouter): void {
        router.register(
            'exec.run',
            async (params) => {
                const record = requireObject(params);
                const command = requiredCommand(record);
                const cwd = optionalString(record, 'cwd');
                const timeoutMs = readTimeout(record, this.config.execTimeoutMs);
                return this.commands.run(() => this.exec.run(command, cwd, timeoutMs));
            },
            { slow: true },
        );
        router.register('exec.spawn', async (params, ctx) => {
            const record = requireObject(params);
            return this.exec.spawn(
                requiredCommand(record),
                optionalString(record, 'cwd'),
                optionalString(record, 'name'),
                ctx.socketId,
                (processId, data) => ctx.notify('exec.output', { processId, data }),
            );
        });
        router.register('exec.open', async (params, ctx) => {
            const processId = requiredString(requireObject(params), 'processId');
            return this.exec.open(processId, ctx.socketId, (data) =>
                ctx.notify('exec.output', { processId, data }),
            );
        });
        router.register('exec.restart', async (params) => {
            return this.exec.restart(requiredString(requireObject(params), 'processId'));
        });
        router.register('exec.kill', async (params) => {
            return this.exec.kill(requiredString(requireObject(params), 'processId'));
        });
        router.register('task.get', async (params) => {
            requireDevId(requiredString(requireObject(params), 'id'));
            return this.task.info();
        });
        router.register('task.open', async (params, ctx) => {
            const id = requiredString(requireObject(params), 'id');
            requireDevId(id);
            return this.task.open(ctx.socketId, (data) => ctx.notify('task.output', { id, data }));
        });
        router.register('task.run', async (params) => {
            requireDevId(requiredString(requireObject(params), 'id'));
            return this.task.run();
        });
        router.register(
            'task.restart',
            async (params) => {
                requireDevId(requiredString(requireObject(params), 'id'));
                return this.task.restart();
            },
            { slow: true },
        );
        router.register('task.stop', async (params) => {
            requireDevId(requiredString(requireObject(params), 'id'));
            return this.task.stop();
        });
        router.register(
            'task.setup',
            async (params) => {
                requireObject(params);
                return this.task.setup();
            },
            { slow: true },
        );
        router.register('pty.create', (params, ctx) => {
            const size = readSize(requireObject(params), false);
            return Promise.resolve(this.pty.create(ctx.socketId, size.cols, size.rows));
        });
        router.register('pty.open', async (params, ctx) => {
            const record = requireObject(params);
            const id = requiredString(record, 'id');
            const size = readSize(record, false);
            return this.pty.open(
                id,
                ctx.socketId,
                (data) => output(ctx, id, data),
                (exitCode) => ctx.notify('pty.exit', { id, exitCode }),
                size.cols,
                size.rows,
            );
        });
        router.register('pty.write', (params) => {
            const record = requireObject(params);
            const size = readSize(record, false);
            return Promise.resolve(
                this.pty.write(
                    requiredString(record, 'id'),
                    requiredString(record, 'data'),
                    size.cols,
                    size.rows,
                ),
            );
        });
        router.register('pty.resize', (params) => {
            const record = requireObject(params);
            const size = readSize(record, true);
            return Promise.resolve(
                this.pty.resize(
                    requiredString(record, 'id'),
                    requiredDim(size.cols),
                    requiredDim(size.rows),
                ),
            );
        });
        router.register('pty.run', (params) => {
            const record = requireObject(params);
            const size = readSize(record, false);
            return Promise.resolve(
                this.pty.run(
                    requiredString(record, 'id'),
                    requiredString(record, 'data'),
                    size.cols,
                    size.rows,
                ),
            );
        });
        router.register('pty.kill', async (params) => {
            return this.pty.kill(requiredString(requireObject(params), 'id'));
        });
        router.register(
            'git.status',
            async (params) => {
                requireObject(params);
                return this.commands.run(() =>
                    gitStatus(this.workspace, this.config.execTimeoutMs),
                );
            },
            { slow: true },
        );
    }

    detach(socketId: string): void {
        this.exec.detach(socketId);
        this.task.detach(socketId);
        this.pty.detach(socketId);
    }

    boot(): void {
        if (this.config.startDevTask) this.task.boot();
    }

    async shutdown(): Promise<void> {
        this.commands.clear();
        await Promise.all([this.task.shutdown(), this.exec.stop(), this.pty.stop()]);
    }
}

export function createAgentRouter(runtime: SandboxRuntime): RpcRouter {
    const router = createRouter(registerFileMethods);
    runtime.bind(router);
    return router;
}

function output(ctx: MethodContext, id: string, data: string): Promise<void> {
    return ctx.notify('pty.output', { id, data });
}

function requiredCommand(record: Record<string, unknown>): string {
    const command = requiredString(record, 'command');
    if (command === '') throw new AgentError('invalid_params', 'Expected command');
    return command;
}

function readTimeout(record: Record<string, unknown>, fallback: number): number {
    const value = optionalInteger(record, 'timeoutMs');
    if (value === undefined) return fallback;
    if (value < 1) throw new AgentError('invalid_params', 'Expected positive timeoutMs');
    return value;
}

function readSize(
    record: Record<string, unknown>,
    required: boolean,
): { cols: number | undefined; rows: number | undefined } {
    const cols = optionalInteger(record, 'cols');
    const rows = optionalInteger(record, 'rows');
    if (required && (cols === undefined || rows === undefined)) {
        throw new AgentError('invalid_params', 'Expected cols and rows');
    }
    if ((cols === undefined) !== (rows === undefined)) {
        throw new AgentError('invalid_params', 'Expected cols and rows together');
    }
    if (cols !== undefined) assertDimension('cols', cols);
    if (rows !== undefined) assertDimension('rows', rows);
    return { cols, rows };
}

function requiredDim(value: number | undefined): number {
    if (value === undefined) throw new AgentError('invalid_params', 'Expected cols and rows');
    return value;
}

function assertDimension(name: string, value: number): void {
    if (value < 1 || value > MAX_DIMENSION) {
        throw new AgentError(
            'invalid_params',
            `Expected ${name} from 1 to ${String(MAX_DIMENSION)}`,
        );
    }
}
