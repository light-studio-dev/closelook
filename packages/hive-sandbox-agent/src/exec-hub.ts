import type { ExecProcessResult, ExecRunResult } from '@onlook/hive-sandbox-contract';

import type { AgentConfig } from './config';
import type { Workspace } from './paths';
import type { ShellHandle } from './proc';
import { AgentError } from './errors';
import { spawnShell } from './proc';
import { scrubEnv } from './scrub';
import { publishChunks, Subscribers } from './subscribers';

const MAX_PROCESSES = 32;

interface Background {
    id: string;
    command: string;
    name?: string;
    cwd: string;
    handle: ShellHandle;
    subs: Subscribers;
}

export class ExecHub {
    private seq = 0;
    private readonly background = new Map<string, Background>();
    private readonly live = new Set<ShellHandle>();

    constructor(
        private readonly workspace: Workspace,
        private readonly config: AgentConfig,
    ) {}

    async run(command: string, cwd: string | undefined, timeoutMs: number): Promise<ExecRunResult> {
        const directory = await this.directory(cwd);
        const handle = this.track(
            spawnShell({
                command,
                cwd: directory,
                env: scrubEnv(process.env),
                cap: this.config.taskLogBytes,
                timeoutMs,
            }),
        );
        const exitCode = await handle.exited;
        const output = handle.output.toString();
        if (exitCode !== 0) {
            throw new AgentError(
                'command_failed',
                exitCode === 124 ? 'Command timed out' : 'Command failed',
                { exitCode, output },
            );
        }
        return { output, exitCode };
    }

    async spawn(
        command: string,
        cwd: string | undefined,
        name: string | undefined,
        socketId: string,
        notify: (processId: string, data: string) => Promise<void>,
    ): Promise<ExecProcessResult> {
        if (this.background.size >= MAX_PROCESSES) {
            throw new AgentError('conflict', 'Too many background processes');
        }
        const directory = await this.directory(cwd);
        this.seq += 1;
        const id = `proc-${String(this.seq)}`;
        const subs = new Subscribers();
        subs.add({ socketId, send: (data) => notify(id, data) });
        const proc: Background = {
            id,
            command,
            cwd: directory,
            subs,
            handle: this.launch(command, directory, subs),
        };
        if (name !== undefined) proc.name = name;
        this.background.set(id, proc);
        return name === undefined ? { processId: id, command } : { processId: id, command, name };
    }

    async open(
        processId: string,
        socketId: string,
        send: (data: string) => Promise<void>,
    ): Promise<{ output: string }> {
        const proc = this.must(processId);
        proc.subs.add({ socketId, send });
        return { output: proc.handle.output.toString() };
    }

    async restart(processId: string): Promise<{ ok: true }> {
        const proc = this.must(processId);
        const previous = proc.handle;
        // Swap first so the old exit does not drop the table row.
        proc.handle = this.launch(proc.command, proc.cwd, proc.subs);
        await previous.kill();
        return { ok: true };
    }

    async kill(processId: string): Promise<{ ok: true }> {
        const proc = this.must(processId);
        this.background.delete(processId);
        await proc.handle.kill();
        return { ok: true };
    }

    detach(socketId: string): void {
        for (const proc of this.background.values()) proc.subs.removeSocket(socketId);
    }

    async stop(): Promise<void> {
        const handles = [...this.live];
        this.background.clear();
        await Promise.all(handles.map((handle) => handle.kill()));
    }

    private launch(command: string, cwd: string, subs: Subscribers): ShellHandle {
        return this.track(
            spawnShell({
                command,
                cwd,
                env: scrubEnv(process.env),
                cap: this.config.taskLogBytes,
                onData: (text) => publishChunks(subs, text),
            }),
        );
    }

    private track(handle: ShellHandle): ShellHandle {
        this.live.add(handle);
        void handle.exited.then(() => {
            this.live.delete(handle);
            // Defer the table removal until after restart has swapped in the new handle.
            for (const [id, proc] of this.background) {
                if (proc.handle === handle) this.background.delete(id);
            }
        });
        return handle;
    }

    private must(processId: string): Background {
        const proc = this.background.get(processId);
        if (proc === undefined) throw new AgentError('not_found', 'Process not found');
        return proc;
    }

    private async directory(cwd: string | undefined): Promise<string> {
        const located = await this.workspace.resolve(cwd ?? '.');
        return located.absolute;
    }
}
