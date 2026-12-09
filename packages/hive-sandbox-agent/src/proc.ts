import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { connect as connectTcp } from 'node:net';
import type { Readable } from 'node:stream';

import { OutputBuffer } from './output-buffer';
import { scrubEnv } from './scrub';

/** setTimeout cannot schedule past 2^31 - 1 ms; a larger delay fires immediately. */
const MAX_TIMEOUT_MS = 2_147_483_647;

const SIGNALS: Record<string, number> = {
    SIGHUP: 1,
    SIGINT: 2,
    SIGQUIT: 3,
    SIGKILL: 9,
    SIGTERM: 15,
};

export function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

export interface ShellOptions {
    command: string;
    cwd: string;
    /** Copied and stripped of `SANDBOX_SESSION_SECRET` before the child starts. */
    env: NodeJS.ProcessEnv;
    /** Retained tail of stdout and of the mixed stream, in bytes. */
    cap: number;
    timeoutMs?: number;
    /** Awaited before more output is read, so a slow socket blocks the pipe. */
    onData?: (text: string) => Promise<void>;
}

export interface ShellHandle {
    pid: number | undefined;
    /** Stdout only. `git status` parses this so hints on stderr cannot corrupt it. */
    stdout: OutputBuffer;
    /** Stdout and stderr in arrival order. */
    output: OutputBuffer;
    exited: Promise<number>;
    kill: () => Promise<void>;
}

/**
 * Run `command` with `/bin/sh -lc` in its own session.
 * A timeout kills the process tree and reports exit code 124, matching GNU timeout.
 */
export function spawnShell(options: ShellOptions): ShellHandle {
    const stdout = new OutputBuffer(options.cap);
    const output = new OutputBuffer(options.cap);
    const env = scrubEnv(options.env);
    let timedOut = false;
    let settled = false;
    let resolveExit: (code: number) => void = () => undefined;
    const exited = new Promise<number>((resolve) => {
        resolveExit = resolve;
    });
    let resolveClosed: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve;
    });

    const finish = (code: number): void => {
        if (settled) return;
        settled = true;
        resolveClosed();
        resolveExit(code);
    };

    const child = spawn('/bin/sh', ['-lc', options.command], {
        cwd: options.cwd,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    const outDecoder = new TextDecoder('utf-8');
    const errDecoder = new TextDecoder('utf-8');
    const pending: Array<{ decoder: TextDecoder; chunk: Buffer; recordStdout: boolean }> = [];
    let pumping = false;
    let stopped = false;
    let chain: Promise<void> = Promise.resolve();

    const resume = (): void => {
        if (stopped) return;
        if (child.stdout.isPaused()) child.stdout.resume();
        if (child.stderr.isPaused()) child.stderr.resume();
    };

    const drainPending = async (): Promise<void> => {
        while (pending.length > 0 && !stopped) {
            const item = pending.shift();
            if (item === undefined) break;
            const text = item.decoder.decode(item.chunk, { stream: true });
            if (text === '') continue;
            output.append(text);
            if (item.recordStdout) stdout.append(text);
            if (options.onData !== undefined) await options.onData(text);
        }
    };

    const schedule = (): void => {
        if (pumping) return;
        pumping = true;
        chain = chain.then(async () => {
            try {
                await drainPending();
            } finally {
                pumping = false;
                if (pending.length > 0 && !stopped) schedule();
                else resume();
            }
        });
    };

    const enqueue = (decoder: TextDecoder, chunk: Buffer, recordStdout: boolean): void => {
        pending.push({ decoder, chunk, recordStdout });
        child.stdout.pause();
        child.stderr.pause();
        schedule();
    };

    listen(child.stdout, (chunk) => {
        enqueue(outDecoder, chunk, true);
    });
    listen(child.stderr, (chunk) => {
        enqueue(errDecoder, chunk, false);
    });

    const timer =
        options.timeoutMs === undefined
            ? null
            : setTimeout(
                  () => {
                      timedOut = true;
                      void kill();
                  },
                  Math.min(Math.max(1, options.timeoutMs), MAX_TIMEOUT_MS),
              );
    timer?.unref();

    child.on('error', (error) => {
        output.append(`${error.message}\n`);
        if (timer !== null) clearTimeout(timer);
        stopped = true;
        finish(127);
    });

    child.on('close', (code, signal) => {
        if (timer !== null) clearTimeout(timer);
        stopped = true;
        void chain.then(async () => {
            const restOut = outDecoder.decode();
            const restErr = errDecoder.decode();
            if (restOut !== '') {
                output.append(restOut);
                stdout.append(restOut);
                if (options.onData !== undefined) await options.onData(restOut);
            }
            if (restErr !== '') {
                output.append(restErr);
                if (options.onData !== undefined) await options.onData(restErr);
            }
            if (timedOut) finish(124);
            else if (code !== null) finish(code);
            else finish(exitFromSignal(signal));
        });
    });

    let killing: Promise<void> | null = null;
    const kill = (): Promise<void> => {
        if (killing !== null) return killing;
        const pid = child.pid;
        if (pid === undefined) {
            finish(127);
            killing = Promise.resolve();
            return killing;
        }
        killing = killProcessTree(pid, closed);
        return killing;
    };

    return { pid: child.pid, stdout, output, exited, kill };
}

function listen(stream: Readable, onChunk: (chunk: Buffer) => void): void {
    stream.on('data', (chunk: Buffer | string) => {
        onChunk(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    stream.on('error', () => {
        /* The close handler reports the process result. */
    });
}

function exitFromSignal(signal: NodeJS.Signals | null): number {
    if (signal === null) return 1;
    const number = SIGNALS[signal];
    return number === undefined ? 1 : 128 + number;
}

/**
 * SIGTERM, then SIGKILL, the process group and every descendant.
 * The group signal is used only when `pid` is the group leader, so a mistake
 * cannot signal the agent itself.
 */
export async function killProcessTree(pid: number, exited: Promise<void>): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 1) return;
    signalTree(pid, 'SIGTERM');
    const done = await Promise.race([exited.then(() => true), delay(400).then(() => false)]);
    if (!done) {
        signalTree(pid, 'SIGKILL');
        await Promise.race([
            exited,
            delay(2000).then(() => {
                console.error(`hive-sandbox-agent: process ${String(pid)} did not exit`);
            }),
        ]);
    }
}

function signalTree(pid: number, signal: NodeJS.Signals): void {
    const members = collectTree(pid);
    if (processGroup(pid) === pid) {
        try {
            process.kill(-pid, signal);
        } catch {
            /* The group is already gone. */
        }
    }
    for (const member of members) {
        try {
            process.kill(member, signal);
        } catch {
            /* Already reaped. */
        }
    }
}

function collectTree(pid: number): number[] {
    const out: number[] = [];
    const stack = [pid];
    const seen = new Set<number>();
    while (stack.length > 0) {
        const current = stack.pop();
        if (current === undefined || seen.has(current)) continue;
        seen.add(current);
        out.push(current);
        for (const child of childPids(current)) stack.push(child);
    }
    return out;
}

function childPids(pid: number): number[] {
    let text = '';
    try {
        text = readFileSync(`/proc/${String(pid)}/task/${String(pid)}/children`, 'utf8');
    } catch {
        return [];
    }
    if (text.trim() === '') return [];
    const ids: number[] = [];
    for (const part of text.trim().split(/\s+/)) {
        const value = Number(part);
        if (Number.isInteger(value) && value > 0) ids.push(value);
    }
    return ids;
}

/** pgrp from `/proc/pid/stat`, or null when the process is already gone. */
export function processGroup(pid: number): number | null {
    let stat = '';
    try {
        stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    } catch {
        return null;
    }
    const end = stat.lastIndexOf(')');
    if (end === -1) return null;
    const rest = stat
        .slice(end + 2)
        .trim()
        .split(/\s+/);
    const pgrp = Number(rest[2]);
    return Number.isInteger(pgrp) && pgrp > 0 ? pgrp : null;
}

export function probePort(port: number, host = '127.0.0.1'): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = connectTcp({ host, port });
        let done = false;
        const finish = (open: boolean): void => {
            if (done) return;
            done = true;
            socket.destroy();
            resolve(open);
        };
        socket.setTimeout(200);
        socket.once('connect', () => {
            finish(true);
        });
        socket.once('timeout', () => {
            finish(false);
        });
        socket.once('error', () => {
            finish(false);
        });
    });
}

export async function waitForPortQuiet(port: number, timeoutMs: number): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (!(await probePort(port))) return;
        await delay(40);
    }
}

/** True when `/proc/pid` exists. `zombie` is state `Z`. */
export function inspectPid(pid: number): { alive: boolean; zombie: boolean } {
    let stat = '';
    try {
        stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    } catch {
        return { alive: false, zombie: false };
    }
    const end = stat.lastIndexOf(')');
    const state =
        end === -1
            ? ''
            : (stat
                  .slice(end + 2)
                  .trim()
                  .split(/\s+/)[0] ?? '');
    return { alive: true, zombie: state === 'Z' };
}
