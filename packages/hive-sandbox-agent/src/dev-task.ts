import { stat } from 'node:fs/promises';
import path from 'node:path';

import type { TaskInfo, TaskSetupResult, TaskState } from '@onlook/hive-sandbox-contract';
import { HIVE_SANDBOX_DEFAULTS } from '@onlook/hive-sandbox-contract';

import type { AgentConfig } from './config';
import type { Workspace } from './paths';
import type { ShellHandle } from './proc';
import { AgentError } from './errors';
import { OutputBuffer } from './output-buffer';
import { isPortListening, listensOnPort, spawnShell, waitForPortQuiet } from './proc';
import { scrubEnv } from './scrub';
import { publishChunks, Subscribers } from './subscribers';

const DEV_ID = HIVE_SANDBOX_DEFAULTS.devTaskId;

/**
 * The single `dev` task. `starting` covers `bun install` and the gap until
 * `SANDBOX_DEV_PORT` accepts a connection. `command` is always
 * `SANDBOX_DEV_COMMAND`, including while install is still running.
 */
export class DevTask {
    private state: TaskState = 'idle';
    private generation = 0;
    private handle: ShellHandle | null = null;
    private setupHandle: ShellHandle | null = null;
    private poll: ReturnType<typeof setTimeout> | null = null;
    private reportedBusy = false;
    private gate: Promise<void> = Promise.resolve();
    private readonly buffer: OutputBuffer;
    private readonly subs = new Subscribers();

    constructor(
        private readonly workspace: Workspace,
        private readonly config: AgentConfig,
    ) {
        this.buffer = new OutputBuffer(config.taskLogBytes);
    }

    info(): TaskInfo {
        return {
            id: DEV_ID,
            name: DEV_ID,
            command: this.config.devCommand,
            state: this.state,
        };
    }

    open(socketId: string, send: (data: string) => Promise<void>): { output: string } {
        this.subs.add({ socketId, send });
        return { output: this.buffer.toString() };
    }

    /** Start when the task is idle, stopped, or in error. A live task is left as it is. */
    run(): { ok: true } {
        if (this.state === 'starting' || this.state === 'running') return { ok: true };
        this.boot();
        return { ok: true };
    }

    async restart(): Promise<{ ok: true }> {
        const generation = this.begin();
        await this.cycle(generation);
        return { ok: true };
    }

    async stop(): Promise<{ ok: true }> {
        this.generation += 1;
        this.clearPoll();
        await this.killHandle();
        this.state = 'stopped';
        return { ok: true };
    }

    /** Runs `SANDBOX_SETUP_COMMAND` and returns its exit code in the result. */
    setup(): Promise<TaskSetupResult> {
        return this.runSetup();
    }

    boot(): void {
        const generation = this.begin();
        void this.cycle(generation).catch((error: unknown) => {
            console.error('hive-sandbox-agent: dev task failed', error);
            if (generation === this.generation) this.state = 'error';
        });
    }

    detach(socketId: string): void {
        this.subs.removeSocket(socketId);
    }

    async shutdown(): Promise<void> {
        this.generation += 1;
        this.clearPoll();
        await this.killHandle();
    }

    private begin(): number {
        this.generation += 1;
        this.state = 'starting';
        this.reportedBusy = false;
        this.clearPoll();
        return this.generation;
    }

    private async cycle(generation: number): Promise<void> {
        await this.killHandle();
        if (generation !== this.generation) return;
        // Every time, not only without node_modules. The folder can come from an
        // install that was cut off, or from Windows, with programs that do not
        // run here. When nothing is missing this takes a fraction of a second.
        const hadPackages = await this.hasNodeModules();
        const setup = await this.runSetup((text) => this.note(text));
        if (generation !== this.generation) return;
        if (setup.exitCode !== 0) {
            if (!hadPackages) {
                this.state = 'error';
                return;
            }
            await this.note('The install failed. Starting with the packages that are there.\n');
        }
        if (generation !== this.generation) return;
        // The previous listener must be gone before a new process can bind the port.
        // A port held by something else is not a reason to stay silent for the whole wait.
        if (isPortListening(this.config.devPort)) this.reportBusyPort();
        await waitForPortQuiet(this.config.devPort, 2000);
        if (generation !== this.generation) return;
        const handle = spawnShell({
            command: this.config.devCommand,
            cwd: this.workspace.root,
            env: this.devEnv(),
            cap: this.config.taskLogBytes,
            onData: (text) => this.note(text),
        });
        if (generation !== this.generation) {
            await handle.kill();
            return;
        }
        this.handle = handle;
        void handle.exited.then(() => {
            if (generation !== this.generation || this.handle !== handle) return;
            this.handle = null;
            this.clearPoll();
            if (this.state !== 'stopped') this.state = 'error';
        });
        this.pollPort(generation, handle);
    }

    private pollPort(generation: number, handle: ShellHandle): void {
        const tick = (): void => {
            this.poll = null;
            if (generation !== this.generation || this.handle !== handle) return;
            const pid = handle.pid;
            if (pid !== undefined && listensOnPort(pid, this.config.devPort)) {
                this.state = 'running';
                return;
            }
            if (isPortListening(this.config.devPort)) this.reportBusyPort();
            this.poll = setTimeout(tick, 150);
            this.poll.unref();
        };
        tick();
    }

    private runSetup(onData?: (text: string) => Promise<void>): Promise<TaskSetupResult> {
        const run = this.gate.then(() => this.execSetup(onData));
        this.gate = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    }

    private async execSetup(onData?: (text: string) => Promise<void>): Promise<TaskSetupResult> {
        const handle = spawnShell({
            command: this.config.setupCommand,
            cwd: this.workspace.root,
            env: scrubEnv(process.env),
            cap: this.config.taskLogBytes,
            timeoutMs: this.config.setupTimeoutSeconds * 1000,
            onData,
        });
        this.setupHandle = handle;
        try {
            const exitCode = await handle.exited;
            return { output: handle.output.toString(), exitCode };
        } finally {
            if (this.setupHandle === handle) this.setupHandle = null;
        }
    }

    private reportBusyPort(): void {
        if (this.reportedBusy) return;
        this.reportedBusy = true;
        const line = `port ${String(this.config.devPort)} is busy`;
        console.error(`hive-sandbox-agent: ${line}`);
        void this.note(`${line}\n`);
    }

    private async note(text: string): Promise<void> {
        this.buffer.append(text);
        await publishChunks(this.subs, text);
    }

    private devEnv(): Record<string, string> {
        const extra: Record<string, string> = {
            PORT: String(this.config.devPort),
        };
        if (this.config.watchPolling) {
            // Watchpack takes a number as the interval in ms. For `true` it
            // looks only every five seconds.
            extra.WATCHPACK_POLLING = String(this.config.watchPollMs);
            extra.CHOKIDAR_USEPOLLING = 'true';
        }
        return scrubEnv(process.env, extra);
    }

    private async hasNodeModules(): Promise<boolean> {
        try {
            const info = await stat(path.join(this.workspace.root, 'node_modules'));
            return info.isDirectory();
        } catch {
            return false;
        }
    }

    private async killHandle(): Promise<void> {
        const setup = this.setupHandle;
        const handle = this.handle;
        this.setupHandle = null;
        this.handle = null;
        await Promise.all([setup?.kill(), handle?.kill()]);
    }

    private clearPoll(): void {
        if (this.poll !== null) clearTimeout(this.poll);
        this.poll = null;
    }
}

export function requireDevId(id: string): void {
    if (id !== DEV_ID) throw new AgentError('task_not_found', 'Task not found');
}
