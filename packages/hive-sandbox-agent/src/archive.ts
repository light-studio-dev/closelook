import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdtemp, open, readdir, readlink, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGzip } from 'node:zlib';
import type { Stats } from 'node:fs';

import { DEFAULT_ARCHIVE_EXCLUDES } from '@onlook/hive-sandbox-contract';

import type { Workspace } from './paths';
import { AgentError, fsErrorCode } from './errors';
import { isExcluded, isHiveTempName } from './paths';

const BLOCK = 512;
/** Uncompressed file bytes. Keeps the temp tar and the agent well under the 2 GB container limit. */
export const ARCHIVE_INPUT_LIMIT = 512 * 1024 * 1024;

interface TarEntry {
    archivePath: string;
    absolute: string;
    mtimeSeconds: number;
    mode: number;
    kind: 'file' | 'directory' | 'symlink';
    size: number;
    linkname?: string;
}

export interface BuiltArchive {
    gzip: Buffer;
    sha256: string;
    chunks: Buffer[];
}

export interface ArchiveSummary {
    byteLength: number;
    sha256: string;
    chunkCount: number;
}

/**
 * tar.gz of `startRelative` (workspace-relative, '' is the project root).
 * Entry names are relative to that directory. Excludes follow spec 10.2.
 * Symlinks are stored as links and are not followed.
 * File bytes are streamed into a temp tar, then gzipped in chunks. Callers
 * receive each gzip chunk and can drop it; the full archive is not kept.
 */
export async function writeArchive(
    workspace: Workspace,
    startRelative: string,
    excludes: readonly string[] | undefined,
    chunkBytes: number,
    writeChunk: (chunk: Buffer) => Promise<void>,
): Promise<ArchiveSummary> {
    const plan = await collectEntries(
        workspace,
        startRelative,
        excludes ?? DEFAULT_ARCHIVE_EXCLUDES,
    );
    let total = 0;
    for (const entry of plan) {
        if (entry.kind === 'file') total += entry.size;
    }
    if (total > ARCHIVE_INPUT_LIMIT) {
        throw new AgentError('internal', 'Archive exceeds 512 MiB');
    }

    const scratch = await mkdtemp(path.join(tmpdir(), 'hive-archive-'));
    const tarPath = path.join(scratch, 'project.tar');
    try {
        await writeTar(tarPath, plan);
        return await gzipChunks(tarPath, chunkBytes, writeChunk);
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
}

/** Collects chunks. Fine for small trees; the socket path uses `writeArchive`. */
export async function buildArchive(
    workspace: Workspace,
    startRelative: string,
    excludes: readonly string[] | undefined,
    chunkBytes: number,
): Promise<BuiltArchive> {
    const chunks: Buffer[] = [];
    const summary = await writeArchive(
        workspace,
        startRelative,
        excludes,
        chunkBytes,
        async (chunk) => {
            chunks.push(chunk);
        },
    );
    return { gzip: Buffer.concat(chunks), chunks, ...summary };
}

async function collectEntries(
    workspace: Workspace,
    startRelative: string,
    excludes: readonly string[],
): Promise<TarEntry[]> {
    let absolute = workspace.abs(startRelative);
    let info: Stats;
    try {
        info = await lstat(absolute);
    } catch (error) {
        if (fsErrorCode(error) === 'ENOENT') {
            throw new AgentError('not_found', 'Not found', { path: startRelative || '.' });
        }
        throw error;
    }
    if (info.isSymbolicLink()) {
        const realTarget = await followInside(workspace, absolute, startRelative || '.');
        if (realTarget === null) {
            throw new AgentError('not_found', 'Not found', { path: startRelative || '.' });
        }
        absolute = realTarget;
        info = await lstat(realTarget);
    }

    const entries: TarEntry[] = [];
    if (info.isDirectory() && !info.isSymbolicLink()) {
        await walkDirectory(absolute, startRelative, '', excludes, entries);
        return entries;
    }

    if (isExcluded(startRelative, excludes)) return entries;
    const name = startRelative === '' ? 'workspace' : path.posix.basename(startRelative);
    entries.push(fileEntry(absolute, name, info));
    return entries;
}

async function walkDirectory(
    absolute: string,
    workspaceRelative: string,
    archiveRelative: string,
    excludes: readonly string[],
    entries: TarEntry[],
): Promise<void> {
    const names = [...(await readdir(absolute))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
        const childWorkspace = workspaceRelative === '' ? name : `${workspaceRelative}/${name}`;
        const childArchive = archiveRelative === '' ? name : `${archiveRelative}/${name}`;
        if (isHiveTempName(name) || isExcluded(childWorkspace, excludes)) continue;
        const childAbsolute = path.join(absolute, name);
        let info: Stats;
        try {
            info = await lstat(childAbsolute);
        } catch (error) {
            if (fsErrorCode(error) === 'ENOENT') continue;
            throw error;
        }
        if (info.isSymbolicLink()) {
            const linkname = await readlink(childAbsolute);
            entries.push({
                archivePath: childArchive,
                absolute: childAbsolute,
                mtimeSeconds: Math.floor(info.mtimeMs / 1000),
                mode: modeOf(info, 0o777),
                kind: 'symlink',
                size: 0,
                linkname,
            });
            continue;
        }
        if (info.isDirectory()) {
            entries.push({
                archivePath: childArchive,
                absolute: childAbsolute,
                mtimeSeconds: Math.floor(info.mtimeMs / 1000),
                mode: modeOf(info, 0o755),
                kind: 'directory',
                size: 0,
            });
            await walkDirectory(childAbsolute, childWorkspace, childArchive, excludes, entries);
            continue;
        }
        if (!info.isFile()) continue;
        entries.push(fileEntry(childAbsolute, childArchive, info));
    }
}

function fileEntry(absolute: string, archivePath: string, info: Stats): TarEntry {
    return {
        archivePath,
        absolute,
        mtimeSeconds: Math.floor(info.mtimeMs / 1000),
        mode: modeOf(info, 0o644),
        kind: 'file',
        size: info.size,
    };
}

function modeOf(info: Stats, fallback: number): number {
    const mode = info.mode & 0o777;
    return mode === 0 ? fallback : mode;
}

/** realpath when the link stays inside the workspace. null when the target is missing. */
async function followInside(
    workspace: Workspace,
    absolute: string,
    input: string,
): Promise<string | null> {
    const link = await readlink(absolute);
    const lexical = path.resolve(path.dirname(absolute), link);
    if (!workspace.contains(lexical)) {
        throw new AgentError('forbidden_path', 'Path escapes workspace', { path: input });
    }
    try {
        const real = await realpath(absolute);
        if (!workspace.contains(real)) {
            throw new AgentError('forbidden_path', 'Path escapes workspace', { path: input });
        }
        return real;
    } catch (error) {
        if (error instanceof AgentError) throw error;
        if (fsErrorCode(error) === 'ENOENT') return null;
        throw error;
    }
}

async function writeTar(tarPath: string, entries: TarEntry[]): Promise<void> {
    const out = createWriteStream(tarPath);
    const failed = new Promise<never>((_resolve, reject) => {
        out.once('error', reject);
    });
    const write = async (data: Buffer): Promise<void> => {
        const finished = Promise.race([
            new Promise<void>((resolve) => {
                if (out.write(data)) resolve();
                else out.once('drain', () => resolve());
            }),
            failed,
        ]);
        await finished;
    };
    try {
        for (const entry of entries) {
            if (entry.kind === 'directory') {
                await write(
                    header({ ...entry, archivePath: entry.archivePath.replace(/\/$/, '') + '/' }),
                );
                continue;
            }
            if (entry.kind === 'symlink') {
                await write(header(entry));
                continue;
            }
            await write(header(entry));
            await writeFileContents(entry, write);
            const padding = (BLOCK - (entry.size % BLOCK)) % BLOCK;
            if (padding > 0) await write(Buffer.alloc(padding));
        }
        await write(Buffer.alloc(BLOCK));
        await write(Buffer.alloc(BLOCK));
        out.end();
        await Promise.race([once(out, 'finish'), failed]);
    } catch (error) {
        out.destroy();
        throw error;
    }
}

async function writeFileContents(
    entry: TarEntry,
    write: (data: Buffer) => Promise<void>,
): Promise<void> {
    const handle = await open(entry.absolute, 'r');
    const buf = Buffer.alloc(64 * 1024);
    let written = 0;
    try {
        while (written < entry.size) {
            const want = Math.min(buf.length, entry.size - written);
            const { bytesRead } = await handle.read(buf, 0, want, written);
            if (bytesRead === 0) break;
            await write(Buffer.from(buf.subarray(0, bytesRead)));
            written += bytesRead;
        }
    } finally {
        await handle.close();
    }
    if (written < entry.size) await write(Buffer.alloc(entry.size - written));
}

async function gzipChunks(
    tarPath: string,
    chunkBytes: number,
    writeChunk: (chunk: Buffer) => Promise<void>,
): Promise<ArchiveSummary> {
    const hash = createHash('sha256');
    let byteLength = 0;
    let chunkCount = 0;
    let carry = Buffer.alloc(0);
    const emit = async (data: Buffer): Promise<void> => {
        if (data.length === 0) return;
        hash.update(data);
        byteLength += data.length;
        carry = carry.length === 0 ? Buffer.from(data) : Buffer.concat([carry, data]);
        while (carry.length >= chunkBytes) {
            const chunk = Buffer.from(carry.subarray(0, chunkBytes));
            carry = Buffer.from(carry.subarray(chunkBytes));
            chunkCount += 1;
            await writeChunk(chunk);
        }
    };
    const gzip = createGzip({ level: 1 });
    const input = createReadStream(tarPath);
    const output = input.pipe(gzip);
    for await (const piece of output) {
        await emit(asBuffer(piece));
    }
    if (carry.length > 0) {
        chunkCount += 1;
        await writeChunk(carry);
    }
    if (chunkCount === 0) {
        chunkCount = 1;
        await writeChunk(Buffer.alloc(0));
    }
    return { byteLength, sha256: hash.digest('hex'), chunkCount };
}

function asBuffer(piece: unknown): Buffer {
    if (Buffer.isBuffer(piece)) return piece;
    if (typeof piece === 'string') return Buffer.from(piece);
    if (piece instanceof Uint8Array) {
        return Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength);
    }
    throw new AgentError('internal', 'Unexpected gzip chunk');
}

function header(entry: TarEntry): Buffer {
    const buf = Buffer.alloc(BLOCK);
    const { name, prefix } = splitTarName(
        entry.kind === 'directory' ? `${entry.archivePath.replace(/\/$/, '')}/` : entry.archivePath,
    );
    writeField(buf, 0, 100, name);
    writeOctal(buf, 100, 8, entry.mode);
    writeOctal(buf, 108, 8, 0);
    writeOctal(buf, 116, 8, 0);
    const size = entry.kind === 'file' ? entry.size : 0;
    writeOctal(buf, 124, 12, size);
    writeOctal(buf, 136, 12, Math.max(0, entry.mtimeSeconds));
    buf.fill(0x20, 148, 156);
    const type = entry.kind === 'directory' ? '5' : entry.kind === 'symlink' ? '2' : '0';
    buf.write(type, 156, 1, 'ascii');
    if (entry.linkname !== undefined) {
        if (Buffer.byteLength(entry.linkname) > 100) {
            throw new AgentError('internal', 'Symlink target exceeds tar link name length');
        }
        writeField(buf, 157, 100, entry.linkname);
    }
    buf.write('ustar\0', 257, 6, 'ascii');
    buf.write('00', 263, 2, 'ascii');
    writeField(buf, 345, 155, prefix);
    let sum = 0;
    for (const byte of buf) sum += byte;
    const checksum = sum.toString(8).padStart(6, '0');
    buf.write(`${checksum}\0 `, 148, 8, 'ascii');
    return buf;
}

function writeField(buf: Buffer, offset: number, length: number, value: string): void {
    const bytes = Buffer.from(value);
    if (bytes.length > length) {
        throw new AgentError('internal', 'Archive path exceeds tar name length');
    }
    bytes.copy(buf, offset);
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
    const digits = Math.max(0, value)
        .toString(8)
        .padStart(length - 1, '0');
    if (digits.length > length - 1) {
        throw new AgentError('internal', 'Tar numeric field overflow');
    }
    buf.write(`${digits}\0`, offset, length, 'ascii');
}

function splitTarName(archivePath: string): { name: string; prefix: string } {
    if (Buffer.byteLength(archivePath) <= 100) return { name: archivePath, prefix: '' };
    const parts = archivePath.split('/');
    for (let i = parts.length - 1; i >= 1; i--) {
        const prefix = parts.slice(0, i).join('/');
        const name = parts.slice(i).join('/');
        if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) {
            return { name, prefix };
        }
    }
    throw new AgentError('internal', `Archive path is too long: ${archivePath}`);
}
