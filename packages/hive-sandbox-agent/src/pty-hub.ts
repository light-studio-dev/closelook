import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';

import type { PtyCreateResult } from '@onlook/hive-sandbox-contract';

import type { AgentConfig } from './config';
import type { Workspace } from './paths';
import type { PtyMaster } from './pty-fd';
import { AgentError } from './errors';
import { OutputBuffer } from './output-buffer';
import { delay, killProcessTree } from './proc';
import { openPty } from './pty-fd';
import { scrubEnv } from './scrub';
import { publishChunks, Subscribers } from './subscribers';

const MAX_TERMINALS = 8;

function exitSignal(signal: NodeJS.Signals | null): number {
    if (signal === 'SIGTERM') return 128 + 15;
    if (signal === 'SIGKILL') return 128 + 9;
    if (signal === 'SIGHUP') return 128 + 1;
    return 1;
}
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

interface ExitSub {
    socketId: string;
    notify: (exitCode: number) => Promise<void>;
}

interface Session {
    id: string;
    name: string;
    master: PtyMaster;
    child: ChildProcess;
    buffer: OutputBuffer;
    subs: Subscribers;
    /** The connection that created the terminal, while it is open. */
    owner: string | null;
    /** When the last connection that used the terminal closed. */
    leftAt: number;
    exits: ExitSub[];
    timer: ReturnType<typeof setInterval>;
    decoder: TextDecoder;
    exited: Promise<void>;
    alive: boolean;
    busy: boolean;
    released: boolean;
}

/** True while the connection that created the terminal, or one that opened it, is there. */
function isUsed(session: Session): boolean {
    return session.owner !== null || !session.subs.empty;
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

    create(socketId: string, cols: number | undefined, rows: number | undefined): PtyCreateResult {
        if (this.sessions.size >= MAX_TERMINALS && !this.dropUnused()) {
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
            owner: socketId,
            leftAt: 0,
            exits: [],
            timer: setInterval(() => {
                this.tick(session);
            }, 10),
            decoder: new TextDecoder('utf-8'),
            exited,
            alive: true,
            busy: false,
            released: false,
        };
        session.timer.unref();
        child.on('exit', (code, signal) => {
            session.alive = false;
            resolveExited();
            clearInterval(session.timer);
            const exitCode = code ?? exitSignal(signal);
            void this.finishSession(session, exitCode);
        });
        this.sessions.set(id, session);
        return { id, name: 'terminal' };
    }

    open(
        id: string,
        socketId: string,
        send: (data: string) => Promise<void>,
        notifyExit: (exitCode: number) => Promise<void>,
        cols: number | undefined,
        rows: number | undefined,
    ): { output: string } {
        const session = this.must(id);
        if (cols !== undefined && rows !== undefined) this.resize(id, cols, rows);
        session.subs.add({ socketId, send });
        const existing = session.exits.findIndex((item) => item.socketId === socketId);
        const exitSub = { socketId, notify: notifyExit };
        if (existing >= 0) session.exits.splice(existing, 1, exitSub);
        else session.exits.push(exitSub);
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

    /** The terminals stay, so that a client can open them again after a lost connection. */
    detach(socketId: string): void {
        for (const session of this.sessions.values()) {
            const used = isUsed(session);
            session.subs.removeSocket(socketId);
            if (session.owner === socketId) session.owner = null;
            if (used && !isUsed(session)) session.leftAt = Date.now();
            for (let index = session.exits.length - 1; index >= 0; index -= 1) {
                if (session.exits[index]?.socketId === socketId) session.exits.splice(index, 1);
            }
        }
    }

    async stop(): Promise<void> {
        const all = [...this.sessions.values()];
        this.sessions.clear();
        await Promise.all(all.map((session) => this.destroy(session)));
    }

    /** Closes the terminal that has gone unused the longest. False when all are in use. */
    private dropUnused(): boolean {
        let oldest: Session | undefined;
        for (const session of this.sessions.values()) {
            if (isUsed(session)) continue;
            if (oldest === undefined || session.leftAt < oldest.leftAt) oldest = session;
        }
        if (oldest === undefined) return false;
        this.sessions.delete(oldest.id);
        void this.destroy(oldest);
        return true;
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
        session.alive = false;
        clearInterval(session.timer);
        session.master.close();
        const pid = session.child.pid;
        if (pid !== undefined) {
            try {
                process.kill(pid, 'SIGKILL');
            } catch {
                /* Already gone. */
            }
            await killProcessTree(pid, session.exited);
        } else {
            session.child.kill('SIGKILL');
        }
        this.release(session, null);
    }

    /**
     * Read whatever the shell wrote before it exited, publish it, then notify
     * `pty.exit`. The slave fd stays open across this drain; `release()` closes
     * it. Closing it earlier lets the kernel discard unread PTY output.
     */
    private async finishSession(session: Session, exitCode: number): Promise<void> {
        const deadline = Date.now() + 200;
        let quiet = 0;
        while (!session.released && Date.now() < deadline) {
            while (session.busy) await delay(5);
            const bytes = session.master.read();
            if (bytes === null) break;
            if (bytes.length === 0) {
                quiet += 1;
                if (quiet >= 3) break;
                await delay(10);
                continue;
            }
            quiet = 0;
            const text = session.decoder.decode(bytes, { stream: true });
            if (text === '') continue;
            session.buffer.append(text);
            session.busy = true;
            try {
                await publishChunks(session.subs, text);
            } finally {
                session.busy = false;
            }
        }
        const tail = session.decoder.decode();
        if (tail !== '') {
            session.buffer.append(tail);
            await publishChunks(session.subs, tail);
        }
        this.release(session, exitCode);
    }

    /** Drop the session so a dead shell does not hold a terminal slot. */
    private release(session: Session, exitCode: number | null): void {
        if (session.released) return;
        session.released = true;
        session.alive = false;
        clearInterval(session.timer);
        this.sessions.delete(session.id);
        session.master.close();
        if (exitCode === null) return;
        const exits = [...session.exits];
        for (const exit of exits) {
            void exit.notify(exitCode).catch(() => {
                /* The socket is already gone. */
            });
        }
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
