import { closeSync, constants, openSync } from 'node:fs';
import { dlopen, FFIType, ptr, read as readMemory } from 'bun:ffi';

/**
 * Bun 1.3.1 accepts `Bun.spawn({ terminal })` and then ignores it: there is no
 * `Bun.Terminal`. A PTY is opened with posix_openpt instead.
 *
 * The master is non-blocking and polled with timeout 0 so the read does not
 * occupy a libuv thread. File operations in the same process keep the pool.
 */

const O_RDWR = 2;
const O_CLOEXEC = 0x8_0000;
const O_NONBLOCK = 0x800;
const F_GETFL = 3;
const F_SETFL = 4;
const TIOCSWINSZ = 0x5414;
const POLLIN = 0x001;
const EAGAIN = 11;
const EINTR = 4;
const EIO = 5;

const libc = dlopen('libc.so.6', {
    posix_openpt: { args: [FFIType.i32], returns: FFIType.i32 },
    grantpt: { args: [FFIType.i32], returns: FFIType.i32 },
    unlockpt: { args: [FFIType.i32], returns: FFIType.i32 },
    ptsname_r: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    ioctl: { args: [FFIType.i32, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
    read: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
    write: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
});

const symbols = libc.symbols;

function errno(): number {
    const location = symbols.__errno_location();
    if (location === null) return 0;
    return readMemory.i32(location);
}

export interface PtyMaster {
    readonly slave: string;
    resize(cols: number, rows: number): void;
    write(data: string): void;
    /**
     * One non-blocking drain. `null` means this master was closed.
     * EOF and EIO do not close it: the kernel drops unread output when the
     * last slave fd closes, so the session holds one until `close()`.
     */
    read(): Uint8Array | null;
    close(): void;
}

export function openPty(cols: number, rows: number): PtyMaster {
    const master = symbols.posix_openpt(O_RDWR | O_CLOEXEC);
    if (master < 0) throw new Error(`posix_openpt failed (${String(errno())})`);
    try {
        if (symbols.grantpt(master) !== 0 || symbols.unlockpt(master) !== 0) {
            throw new Error(`grantpt failed (${String(errno())})`);
        }
        const name = new Uint8Array(64);
        if (symbols.ptsname_r(master, ptr(name), BigInt(name.length)) !== 0) {
            throw new Error(`ptsname_r failed (${String(errno())})`);
        }
        const zero = name.indexOf(0);
        const slave = new TextDecoder().decode(name.subarray(0, zero === -1 ? name.length : zero));
        if (!/^\/dev\/pts\/\d+$/.test(slave)) {
            throw new Error(`unexpected pty path ${slave}`);
        }
        const flags = symbols.fcntl(master, F_GETFL, 0);
        if (flags < 0 || symbols.fcntl(master, F_SETFL, flags | O_NONBLOCK) !== 0) {
            throw new Error(`fcntl failed (${String(errno())})`);
        }
        const pty = new Master(master, slave);
        pty.resize(cols, rows);
        return pty;
    } catch (error) {
        symbols.close(master);
        throw error;
    }
}

class Master implements PtyMaster {
    private closed = false;
    private readonly pollfd = new Uint8Array(8);
    private readonly scratch = new Uint8Array(16 * 1024);
    private pending: Buffer = Buffer.alloc(0);
    /** Kept open so shell exit does not discard unread output. */
    private readonly slaveFd: number;

    constructor(
        private readonly fd: number,
        readonly slave: string,
    ) {
        // O_NOCTTY: this fd must not become the agent's controlling terminal.
        // O_CLOEXEC is 0x80000 on Linux; this @types/node build does not name it.
        this.slaveFd = openSync(slave, constants.O_RDWR | constants.O_NOCTTY | 0x8_0000);
    }

    resize(cols: number, rows: number): void {
        if (this.closed) return;
        const winsize = new Uint16Array([rows, cols, 0, 0]);
        const bytes = new Uint8Array(winsize.buffer);
        if (symbols.ioctl(this.fd, BigInt(TIOCSWINSZ), ptr(bytes)) !== 0) {
            throw new Error(`TIOCSWINSZ failed (${String(errno())})`);
        }
    }

    write(data: string): void {
        if (data === '' || this.closed) return;
        const extra = new TextEncoder().encode(data);
        const joined = new Uint8Array(this.pending.length + extra.length);
        joined.set(this.pending, 0);
        joined.set(extra, this.pending.length);
        this.pending = this.flush(joined);
    }

    read(): Uint8Array | null {
        if (this.closed) return null;
        this.pending = this.flush(this.pending);
        if (!this.readable()) return new Uint8Array(0);
        const parts: Uint8Array[] = [];
        let total = 0;
        for (;;) {
            const n = symbols.read(this.fd, ptr(this.scratch), BigInt(this.scratch.length));
            if (n > 0n) {
                const count = Number(n);
                parts.push(this.scratch.slice(0, count));
                total += count;
                if (total >= this.scratch.length) break;
                continue;
            }
            // Hangup can arrive before the child-exit handler drains. Closing
            // here would drop the slave fd and the bytes still in the PTY.
            break;
        }
        if (parts.length === 0) return new Uint8Array(0);
        if (parts.length === 1) return parts[0] ?? new Uint8Array(0);
        const joined = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
            joined.set(part, offset);
            offset += part.length;
        }
        return joined;
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        try {
            closeSync(this.slaveFd);
        } catch {
            /* Already closed. */
        }
        symbols.close(this.fd);
    }

    private readable(): boolean {
        const view = new DataView(this.pollfd.buffer);
        view.setInt32(0, this.fd, true);
        view.setInt16(4, POLLIN, true);
        view.setInt16(6, 0, true);
        const ready = symbols.poll(ptr(this.pollfd), 1n, 0);
        if (ready < 0 && errno() === EINTR) return false;
        if (ready <= 0) return false;
        const revents = view.getInt16(6, true);
        // POLLHUP can arrive with unread bytes. Close only after read() sees EOF.
        return revents !== 0;
    }

    private flush(bytes: Uint8Array): Buffer {
        let offset = 0;
        while (offset < bytes.length) {
            const rest = bytes.subarray(offset);
            const n = symbols.write(this.fd, ptr(rest), BigInt(rest.length));
            if (n > 0n) {
                offset += Number(n);
                continue;
            }
            const code = errno();
            if (code === EAGAIN || code === EINTR) break;
            if (code === EIO) this.close();
            break;
        }
        if (offset >= bytes.length) return Buffer.alloc(0);
        const kept = bytes.subarray(offset);
        const cap = 256 * 1024;
        const sliced = kept.length > cap ? kept.subarray(kept.length - cap) : kept;
        return Buffer.from(sliced);
    }
}
