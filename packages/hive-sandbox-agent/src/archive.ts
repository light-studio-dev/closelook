import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Stats } from 'node:fs';

import { DEFAULT_ARCHIVE_EXCLUDES } from '@onlook/hive-sandbox-contract';

import type { Workspace } from './paths';
import { AgentError, fsErrorCode } from './errors';
import { isExcluded } from './paths';

const BLOCK = 512;

interface TarEntry {
    archivePath: string;
    mtimeSeconds: number;
    mode: number;
    kind: 'file' | 'directory' | 'symlink';
    data?: Buffer;
    linkname?: string;
}

export interface BuiltArchive {
    gzip: Buffer;
    sha256: string;
    chunks: Buffer[];
}

/**
 * tar.gz of `startRelative` (workspace-relative, '' is the project root).
 * Entry names are relative to that directory. Excludes follow spec 10.2.
 * Symlinks are stored as links and are not followed.
 */
export async function buildArchive(
    workspace: Workspace,
    startRelative: string,
    excludes: readonly string[] | undefined,
    chunkBytes: number,
): Promise<BuiltArchive> {
    const tokens = excludes ?? DEFAULT_ARCHIVE_EXCLUDES;
    const entries = await collectEntries(workspace, startRelative, tokens);
    const tar = encodeTar(entries);
    const gzip = gzipSync(tar);
    const chunks: Buffer[] = [];
    if (gzip.length === 0) {
        chunks.push(Buffer.alloc(0));
    } else {
        for (let offset = 0; offset < gzip.length; offset += chunkBytes) {
            chunks.push(gzip.subarray(offset, Math.min(offset + chunkBytes, gzip.length)));
        }
    }
    return {
        gzip,
        sha256: createHash('sha256').update(gzip).digest('hex'),
        chunks,
    };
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
    entries.push(await fileEntry(absolute, name, info));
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
        if (isExcluded(childWorkspace, excludes)) continue;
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
                mtimeSeconds: Math.floor(info.mtimeMs / 1000),
                mode: modeOf(info, 0o777),
                kind: 'symlink',
                linkname,
            });
            continue;
        }
        if (info.isDirectory()) {
            entries.push({
                archivePath: childArchive,
                mtimeSeconds: Math.floor(info.mtimeMs / 1000),
                mode: modeOf(info, 0o755),
                kind: 'directory',
            });
            await walkDirectory(childAbsolute, childWorkspace, childArchive, excludes, entries);
            continue;
        }
        if (!info.isFile()) continue;
        entries.push(await fileEntry(childAbsolute, childArchive, info));
    }
}

async function fileEntry(absolute: string, archivePath: string, info: Stats): Promise<TarEntry> {
    return {
        archivePath,
        mtimeSeconds: Math.floor(info.mtimeMs / 1000),
        mode: modeOf(info, 0o644),
        kind: 'file',
        data: await readFile(absolute),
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

function encodeTar(entries: TarEntry[]): Buffer {
    const blocks: Buffer[] = [];
    for (const entry of entries) {
        if (entry.kind === 'directory') {
            blocks.push(
                header({ ...entry, archivePath: entry.archivePath.replace(/\/$/, '') + '/' }),
            );
            continue;
        }
        if (entry.kind === 'symlink') {
            blocks.push(header(entry));
            continue;
        }
        const data = entry.data ?? Buffer.alloc(0);
        blocks.push(header({ ...entry, data }));
        blocks.push(data);
        const padding = (BLOCK - (data.length % BLOCK)) % BLOCK;
        if (padding > 0) blocks.push(Buffer.alloc(padding));
    }
    blocks.push(Buffer.alloc(BLOCK));
    blocks.push(Buffer.alloc(BLOCK));
    return Buffer.concat(blocks);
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
    const size = entry.kind === 'file' ? (entry.data?.length ?? 0) : 0;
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
