import { dlopen, FFIType, ptr } from 'bun:ffi';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { connect as connectTcp } from 'node:net';

import { OutputBuffer } from './output-buffer';
import { scrubEnv } from './scrub';

/** setTimeout cannot schedule past 2^31 - 1 ms; a larger delay fires immediately. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** After the shell exits, keep reading so a background writer cannot hold the RPC. */
const DRAIN_GRACE_MS = 100;

const PIPE_NONBLOCK = 0x800;
const PIPE_CLOEXEC = 0x8_0000;
const READ_SIZE = 256 * 1024;
const F_SETPIPE_SZ = 1031;

// Bun's child-process pipes read ahead into the heap even when paused. These
// fds stay in the kernel until we read them, so a slow subscriber blocks the
// child instead of growing RSS.
const F_GETFL = 3;
const F_SETFL = 4;

const pipeLib = dlopen('libc.so.6', {
    pipe2: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    read: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
});
const pipeSymbols = pipeLib.symbols;
const pipeScratch = Buffer.alloc(READ_SIZE);

interface BytePipe {
    readFd: number;
    writeFd: number;
}

function openBytePipe(): BytePipe {
    const ids = new Int32Array(2);
    // CLOEXEC only. The child's write end must block when the buffer is full;
    // O_NONBLOCK would make `head` fail with EAGAIN instead of waiting.
    if (pipeSymbols.pipe2(ptr(new Uint8Array(ids.buffer)), PIPE_CLOEXEC) !== 0) {
        throw new Error('pipe2 failed');
    }
    const readFd = ids[0];
    const writeFd = ids[1];
    if (readFd === undefined || writeFd === undefined) throw new Error('pipe2 failed');
    const flags = pipeSymbols.fcntl(readFd, F_GETFL, 0);
    if (flags < 0 || pipeSymbols.fcntl(readFd, F_SETFL, flags | PIPE_NONBLOCK) !== 0) {
        pipeSymbols.close(readFd);
        pipeSymbols.close(writeFd);
        throw new Error('fcntl failed');
    }
    // Best effort: a larger kernel buffer means fewer wakeups. Userspace still
    // stops at PENDING_CAP, so a slow subscriber does not hold the whole stream.
    pipeSymbols.fcntl(readFd, F_SETPIPE_SZ, 1024 * 1024);
    return { readFd, writeFd };
}

function readPipe(fd: number): Buffer | null {
    const n = pipeSymbols.read(fd, ptr(pipeScratch), BigInt(pipeScratch.length));
    if (n > 0n) return Buffer.from(pipeScratch.subarray(0, Number(n)));
    return null;
}

function closeFd(fd: number): void {
    pipeSymbols.close(fd);
}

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
    let outPipe: BytePipe;
    let errPipe: BytePipe;
    try {
        outPipe = openBytePipe();
        errPipe = openBytePipe();
    } catch {
        finish(127);
        return deadHandle(stdout, output, exited);
    }
    let child;
    try {
        child = spawn(program, argv.slice(1), {
            cwd: options.cwd,
            env,
            detached: true,
            stdio: ['ignore', outPipe.writeFd, errPipe.writeFd],
        });
    } catch (error) {
        closeFd(outPipe.readFd);
        closeFd(outPipe.writeFd);
        closeFd(errPipe.readFd);
        closeFd(errPipe.writeFd);
        output.append(`${error instanceof Error ? error.message : 'spawn failed'}\n`);
        finish(127);
        return deadHandle(stdout, output, exited);
    }
    // The child has its own copies. Closing these lets a normal exit deliver EOF.
    closeFd(outPipe.writeFd);
    closeFd(errPipe.writeFd);

    const outDecoder = new TextDecoder('utf-8');
    const errDecoder = new TextDecoder('utf-8');
    const pending: Array<{ decoder: TextDecoder; chunk: Buffer; recordStdout: boolean }> = [];
    // A slow subscriber must not queue the child's whole output in this process.
    const PENDING_CAP = 256 * 1024;
    let pendingBytes = 0;
    let pumping = false;
    let stopped = false;
    let finishing = false;
    let sawExit = false;
    let chain: Promise<void> = Promise.resolve();

    const drainPending = async (): Promise<void> => {
        while (pending.length > 0) {
            const item = pending.shift();
            if (item === undefined) break;
            pendingBytes -= item.chunk.length;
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
                if (!stopped && !finishing && !sawExit && pending.length > 0) schedule();
                else if (!stopped && !finishing && !sawExit) {
                    hot = pumpStreams();
                    arm();
                }
            }
        });
    };

    const takeReady = (fd: number, decoder: TextDecoder, recordStdout: boolean): boolean => {
        let pulled = false;
        while (pendingBytes < PENDING_CAP) {
            const bytes = readPipe(fd);
            if (bytes === null) break;
            pendingBytes += bytes.length;
            pending.push({ decoder, chunk: bytes, recordStdout });
            pulled = true;
        }
        return pulled;
    };

    // Non-blocking reads. Each wakeup drains until EAGAIN or the cap. Past the
    // cap the kernel pipe fills and the child blocks. After the shell exits,
    // only the bounded exit path reads, so a background writer cannot pin the RPC.
    const pumpStreams = (): boolean => {
        if (finishing || stopped || sawExit || pumping) return false;
        const got =
            takeReady(outPipe.readFd, outDecoder, true) ||
            takeReady(errPipe.readFd, errDecoder, false);
        if (got) schedule();
        return got;
    };

    // Immediate wakeups while bytes are flowing; a slow poll only after EAGAIN
    // so an idle command does not spin the event loop.
    let wake: (() => void) | null = null;
    let hot = true;
    const disarm = (): void => {
        if (wake === null) return;
        wake();
        wake = null;
    };
    const arm = (): void => {
        if (wake !== null || finishing || stopped || sawExit) return;
        const fire = (): void => {
            wake = null;
            if (finishing || stopped || sawExit) return;
            const got = pumpStreams();
            if (finishing || stopped || sawExit || pumping) return;
            hot = got;
            arm();
        };
        if (hot) {
            const handle = setImmediate(fire);
            handle.unref();
            wake = () => {
                clearImmediate(handle);
            };
        } else {
            const handle = setTimeout(fire, 10);
            handle.unref();
            wake = () => {
                clearTimeout(handle);
            };
        }
    };
    arm();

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
        disarm();
        closeFd(outPipe.readFd);
        closeFd(errPipe.readFd);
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
    child.on('exit', (code, signal) => {
        sawExit = true;
        const exitCode = timedOut ? 124 : (code ?? exitFromSignal(signal));
        const grace = setTimeout(() => {
            // Wait out the subscriber, then take bytes already sitting in the
            // pipe buffers. Four reads empty a full one. They stop even if a
            // background job is still writing.
            const pipes = [
                { reads: 4, take: () => takeReady(outPipe.readFd, outDecoder, true) },
                { reads: 4, take: () => takeReady(errPipe.readFd, errDecoder, false) },
            ];
            const takeOne = (): boolean =>
                pipes.some((pipe) => {
                    if (pipe.reads === 0 || !pipe.take()) return false;
                    pipe.reads -= 1;
                    return true;
                });
            const settle = (): void => {
                void chain.then(
                    () => {
                        if (finishing) return;
                        if (pending.length > 0 || pumping) {
                            if (!pumping && pending.length > 0) schedule();
                            settle();
                            return;
                        }
                        if (takeOne()) {
                            schedule();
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
