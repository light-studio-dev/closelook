import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';

import type { PtyCreateResult } from '@onlook/hive-sandbox-contract';

import type { AgentConfig } from './config';
import type { Workspace } from './paths';
import type { PtyMaster } from './pty-fd';
import { AgentError } from './errors';
import { OutputBuffer } from './output-buffer';
import { killProcessTree } from './proc';
import { openPty } from './pty-fd';
import { scrubEnv } from './scrub';
import { publishChunks, Subscribers } from './subscribers';

const MAX_TERMINALS = 8;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

interface Session {
    id: string;
    name: string;
    master: PtyMaster;
    child: ChildProcess;
    buffer: OutputBuffer;
    subs: Subscribers;
    timer: ReturnType<typeof setInterval>;
    decoder: TextDecoder;
    exited: Promise<void>;
    alive: boolean;
    busy: boolean;
}

/**
 * Interactive bash when `/bin/bash` exists, otherwise `sh`.
 * The shell is a session leader (`detached`) and opens the slave itself,
 * which makes that slave its controlling terminal.
 */
export class PtyHub {
    private seq = 0;
    private readonly sessions = new Map<string, Session>();

    constructor(
        private readonly workspace: Workspace,
        private readonly config: AgentConfig,
    ) {}

    create(cols: number | undefined, rows: number | undefined): PtyCreateResult {
        if (this.sessions.size >= MAX_TERMINALS) {
            throw new AgentError('conflict', 'Too many terminals');
        }
        const width = cols ?? DEFAULT_COLS;
        const height = rows ?? DEFAULT_ROWS;
        let master: PtyMaster;
        try {
            master = openPty(width, height);
        } catch (error) {
            console.error('hive-sandbox-agent: pty open failed', error);
            throw new AgentError('internal', 'PTY is unavailable');
        }
        this.seq += 1;
        const id = `pty-${String(this.seq)}`;
        const shell = existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
        const child = spawn(
            '/bin/sh',
            ['-c', `exec ${shell} -i < ${master.slave} > ${master.slave} 2>&1`],
            {
                cwd: this.workspace.root,
                env: scrubEnv(process.env, { TERM: 'xterm-256color' }),
                detached: true,
                stdio: 'ignore',
            },
        );
        let resolveExited: () => void = () => undefined;
        const exited = new Promise<void>((resolve) => {
            resolveExited = resolve;
        });
        child.on('error', () => {
            resolveExited();
        });
        const session: Session = {
            id,
            name: 'terminal',
            master,
            child,
            buffer: new OutputBuffer(this.config.taskLogBytes),
            subs: new Subscribers(),
            timer: setInterval(() => {
                this.tick(session);
            }, 10),
            decoder: new TextDecoder('utf-8'),
            exited,
            alive: true,
            busy: false,
        };
        session.timer.unref();
        child.on('exit', () => {
            session.alive = false;
            resolveExited();
            this.tick(session);
        });
        this.sessions.set(id, session);
        return { id, name: 'terminal' };
    }

    open(
        id: string,
        socketId: string,
        send: (data: string) => Promise<void>,
        cols: number | undefined,
        rows: number | undefined,
    ): { output: string } {
        const session = this.must(id);
        if (cols !== undefined && rows !== undefined) this.resize(id, cols, rows);
        session.subs.add({ socketId, send });
        return { output: session.buffer.toString() };
    }

    write(
        id: string,
        data: string,
        cols: number | undefined,
        rows: number | undefined,
    ): { ok: true } {
        const session = this.mustAlive(id);
        if (cols !== undefined && rows !== undefined) session.master.resize(cols, rows);
        session.master.write(data);
        return { ok: true };
    }

    resize(id: string, cols: number, rows: number): { ok: true } {
        const session = this.mustAlive(id);
        session.master.resize(cols, rows);
        return { ok: true };
    }

    /** Appends a newline when the line has none, and does not wait for the shell. */
    run(
        id: string,
        data: string,
        cols: number | undefined,
        rows: number | undefined,
    ): { ok: true } {
        const line = data.endsWith('\n') ? data : `${data}\n`;
        return this.write(id, line, cols, rows);
    }

    async kill(id: string): Promise<{ ok: true }> {
        const session = this.must(id);
        this.sessions.delete(id);
        await this.destroy(session);
        return { ok: true };
    }

    detach(socketId: string): void {
        for (const session of this.sessions.values()) session.subs.removeSocket(socketId);
    }

    async stop(): Promise<void> {
        const all = [...this.sessions.values()];
        this.sessions.clear();
        await Promise.all(all.map((session) => this.destroy(session)));
    }

    private tick(session: Session): void {
        if (session.busy) return;
        const bytes = session.master.read();
        if (bytes === null) {
            session.alive = false;
            return;
        }
        if (bytes.length === 0) return;
        const text = session.decoder.decode(bytes, { stream: true });
        if (text === '') return;
        session.buffer.append(text);
        session.busy = true;
        void publishChunks(session.subs, text).finally(() => {
            session.busy = false;
        });
    }

    private async destroy(session: Session): Promise<void> {
        clearInterval(session.timer);
        session.alive = false;
        session.master.close();
        const pid = session.child.pid;
        if (pid !== undefined) await killProcessTree(pid, session.exited);
        else session.child.kill('SIGKILL');
    }

    private must(id: string): Session {
        const session = this.sessions.get(id);
        if (session === undefined) throw new AgentError('not_found', 'Terminal not found');
        return session;
    }

    private mustAlive(id: string): Session {
        const session = this.must(id);
        if (!session.alive) throw new AgentError('not_found', 'Terminal not found');
        return session;
    }
}
