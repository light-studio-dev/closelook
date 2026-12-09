import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { connect as connectTcp } from 'node:net';
import type { Readable } from 'node:stream';

import { OutputBuffer } from './output-buffer';
import { scrubEnv } from './scrub';

/** setTimeout cannot schedule past 2^31 - 1 ms; a larger delay fires immediately. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** After the shell exits, keep reading so a background writer cannot hold the RPC. */
const DRAIN_GRACE_MS = 100;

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
    /** Shell string for `/bin/sh -lc`. Ignored when `argv` is set. */
    command: string;
    /** Spawn this argv directly, with no shell. Used for `git`. */
    argv?: string[];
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

    const argv = options.argv ?? ['/bin/sh', '-lc', options.command];
    const program = argv[0];
    if (program === undefined) {
        finish(127);
        return deadHandle(stdout, output, exited);
    }
    const child = spawn(program, argv.slice(1), {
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
    let finishing = false;
    let sawExit = false;
    let chain: Promise<void> = Promise.resolve();

    const resume = (): void => {
        // After the shell exits, resuming would follow a background writer that
        // still holds the pipe. The exit path reads only what is already buffered.
        if (stopped || sawExit) return;
        if (child.stdout.isPaused()) child.stdout.resume();
        if (child.stderr.isPaused()) child.stderr.resume();
    };

    const drainPending = async (): Promise<void> => {
        while (pending.length > 0) {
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
        if (finishing) return;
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

    // Detached children are their own group leaders. Remember that id: after the
    // leader exits, /proc is gone, but kill(-pgid) still reaches the group.
    const pgid =
        child.pid !== undefined && processGroup(child.pid) === child.pid ? child.pid : null;

    const timer =
        options.timeoutMs === undefined
            ? null
            : setTimeout(
                  () => {
                      if (sawExit) return;
                      timedOut = true;
                      signalStoredGroup(pgid, 'SIGKILL');
                      if (child.pid !== undefined) signalTree(child.pid, 'SIGKILL');
                  },
                  Math.min(Math.max(1, options.timeoutMs), MAX_TIMEOUT_MS),
              );
    timer?.unref();

    const complete = (exitCode: number): void => {
        if (finishing) return;
        finishing = true;
        if (timer !== null) clearTimeout(timer);
        // The shell's own exit does not kill the group. `nohup server &` keeps
        // running. Timeout and kill() still signal the group recorded at spawn.
        stopped = true;
        try {
            child.stdout.destroy();
        } catch {
            /* The pipe is already closed. */
        }
        try {
            child.stderr.destroy();
        } catch {
            /* The pipe is already closed. */
        }
        const restOut = outDecoder.decode();
        const restErr = errDecoder.decode();
        if (restOut !== '') {
            output.append(restOut);
            stdout.append(restOut);
        }
        if (restErr !== '') output.append(restErr);
        finish(exitCode);
    };

    child.on('error', (error) => {
        output.append(`${error.message}\n`);
        sawExit = true;
        complete(127);
    });

    // 'close' waits until every inherited pipe closes. A background job or a
    // setsid daemon can hold them forever, so the RPC finishes on 'exit'.
    const pullBuffered = (): void => {
        const take = (stream: Readable, decoder: TextDecoder, recordStdout: boolean): void => {
            while (stream.readableLength > 0) {
                const chunk: unknown = stream.read();
                if (chunk === null) break;
                enqueue(
                    decoder,
                    typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer),
                    recordStdout,
                );
            }
        };
        take(child.stdout, outDecoder, true);
        take(child.stderr, errDecoder, false);
    };

    child.on('exit', (code, signal) => {
        sawExit = true;
        const exitCode = timedOut ? 124 : (code ?? exitFromSignal(signal));
        const grace = setTimeout(() => {
            // Wait out the subscriber, then take bytes already sitting in the
            // pipe buffer. Do not keep reading a background job that holds it.
            const settle = (): void => {
                void chain.then(
                    () => {
                        if (finishing) return;
                        pullBuffered();
                        if (pending.length > 0 || pumping) {
                            settle();
                            return;
                        }
                        complete(exitCode);
                    },
                    () => {
                        complete(exitCode);
                    },
                );
            };
            settle();
        }, DRAIN_GRACE_MS);
        grace.unref();
    });

    let killing: Promise<void> | null = null;
    const kill = (): Promise<void> => {
        if (killing !== null) return killing;
        // The leader may have exited and its pid reused. Do not signal then.
        if (sawExit) {
            killing = closed;
            return killing;
        }
        signalStoredGroup(pgid, 'SIGKILL');
        const pid = child.pid;
        if (pid === undefined) {
            complete(timedOut ? 124 : 127);
            killing = closed;
            return killing;
        }
        killing = killProcessTree(pid, closed);
        return killing;
    };

    return { pid: child.pid, stdout, output, exited, kill };
}

function deadHandle(
    stdout: OutputBuffer,
    output: OutputBuffer,
    exited: Promise<number>,
): ShellHandle {
    return {
        pid: undefined,
        stdout,
        output,
        exited,
        kill: () => Promise.resolve(),
    };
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

/** `pgid` was recorded while the leader was alive. The group can outlive it. */
function signalStoredGroup(pgid: number | null, signal: NodeJS.Signals): void {
    if (pgid === null || pgid <= 1) return;
    try {
        process.kill(-pgid, signal);
    } catch {
        /* No members left in the group. */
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

/**
 * True when `pid` or a descendant holds a listening TCP socket on `port`.
 * An unrelated process on that port does not count.
 */
export function isPortListening(port: number): boolean {
    return listeningInodes(port).size > 0;
}

export function listensOnPort(pid: number, port: number): boolean {
    const inodes = listeningInodes(port);
    if (inodes.size === 0) return false;
    const members = collectTree(pid);
    for (const member of members) {
        if (processHasInode(member, inodes)) return true;
    }
    return false;
}

function listeningInodes(port: number): Set<string> {
    const inodes = new Set<string>();
    for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
        let text = '';
        try {
            text = readFileSync(file, 'utf8');
        } catch {
            continue;
        }
        for (const line of text.split('\n').slice(1)) {
            const fields = line.trim().split(/\s+/);
            const local = fields[1];
            const state = fields[3];
            const inode = fields[9];
            if (local === undefined || state !== '0A' || inode === undefined) continue;
            const hex = local.slice(local.lastIndexOf(':') + 1);
            if (Number.parseInt(hex, 16) === port) inodes.add(inode);
        }
    }
    return inodes;
}

function processHasInode(pid: number, inodes: Set<string>): boolean {
    let names: string[] = [];
    try {
        names = readdirSync(`/proc/${String(pid)}/fd`);
    } catch {
        return false;
    }
    for (const name of names) {
        try {
            const link = readlinkSync(`/proc/${String(pid)}/fd/${name}`);
            const match = /^socket:\[(\d+)\]$/.exec(link);
            if (match?.[1] !== undefined && inodes.has(match[1])) return true;
        } catch {
            /* The fd closed while we were looking. */
        }
    }
    return false;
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
