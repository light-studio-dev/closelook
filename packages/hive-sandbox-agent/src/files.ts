import { randomBytes } from 'node:crypto';
import {
    chmod,
    copyFile,
    lstat,
    mkdir,
    readdir,
    readFile,
    readlink,
    realpath,
    rename,
    rm,
    stat,
    symlink,
    unlink,
    writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import type { Stats } from 'node:fs';

import type {
    FileKind,
    FsFileContent,
    FsListResult,
    FsOkResult,
    FsStatResult,
} from '@onlook/hive-sandbox-contract';

import type { Workspace } from './paths';
import { decodeBase64, isBinaryFile } from './binary';
import { AgentError, fsErrorCode, mapFsError } from './errors';
import { isHiveTempName } from './paths';

export async function readWorkspaceFile(
    workspace: Workspace,
    input: string,
    sniffBytes: number,
): Promise<FsFileContent> {
    const located = await workspace.resolve(input);
    const info = await lstatOrThrow(located.absolute, input);
    if (await isDirectory(info, located.absolute, input, workspace)) {
        throw new AgentError('not_a_file', 'Not a file', { path: input });
    }
    let bytes: Buffer;
    try {
        bytes = await readFile(located.absolute);
    } catch (error) {
        throw mapFsError(error, input);
    }
    if (isBinaryFile(located.relative, bytes, sniffBytes)) {
        return {
            path: located.relative,
            type: 'binary',
            encoding: 'base64',
            content: bytes.toString('base64'),
        };
    }
    return { path: located.relative, type: 'text', content: bytes.toString('utf8') };
}

export async function writeWorkspaceFile(
    workspace: Workspace,
    input: string,
    bytes: Buffer,
    overwrite: boolean,
): Promise<FsOkResult> {
    const located = await workspace.resolve(input);
    let destination = located.absolute;
    let existingMode: number | undefined;
    try {
        const existing = await lstat(located.absolute);
        if (existing.isSymbolicLink()) {
            const real = await realTargetInside(workspace, located.absolute, input);
            const followed = await stat(real);
            if (followed.isDirectory()) {
                throw new AgentError('not_a_file', 'Not a file', { path: input });
            }
            if (!overwrite)
                throw new AgentError('already_exists', 'Already exists', { path: input });
            destination = real;
            existingMode = followed.mode & 0o777;
        } else if (existing.isDirectory()) {
            throw new AgentError('not_a_file', 'Not a file', { path: input });
        } else {
            if (!overwrite)
                throw new AgentError('already_exists', 'Already exists', { path: input });
            existingMode = existing.mode & 0o777;
        }
    } catch (error) {
        if (error instanceof AgentError) throw error;
        if (fsErrorCode(error) !== 'ENOENT') throw mapFsError(error, input);
    }
    const parent = path.dirname(destination);
    let parentInfo: Stats;
    try {
        parentInfo = await lstat(parent);
    } catch (error) {
        throw mapFsError(error, input);
    }
    if (!(await isDirectory(parentInfo, parent, input, workspace))) {
        throw new AgentError('not_a_directory', 'Not a directory', { path: input });
    }
    try {
        if (!overwrite) {
            await writeFile(destination, bytes, { flag: 'wx' });
            return { ok: true };
        }
        const temporary = path.join(
            parent,
            `.${path.basename(destination)}.${randomBytes(6).toString('hex')}.hive-tmp`,
        );
        try {
            await writeFile(temporary, bytes, { flag: 'wx' });
            if (existingMode !== undefined) await chmod(temporary, existingMode);
            await rename(temporary, destination);
        } catch (error) {
            await unlink(temporary).catch(() => undefined);
            throw error;
        }
    } catch (error) {
        throw mapFsError(error, input);
    }
    return { ok: true };
}

async function realTargetInside(
    workspace: Workspace,
    absolute: string,
    input: string,
): Promise<string> {
    let real: string;
    try {
        real = await realpath(absolute);
    } catch (error) {
        if (fsErrorCode(error) === 'ENOENT') {
            const link = await readlink(absolute);
            const lexical = path.resolve(path.dirname(absolute), link);
            if (!workspace.contains(lexical)) {
                throw new AgentError('forbidden_path', 'Path escapes workspace', { path: input });
            }
        }
        throw mapFsError(error, input);
    }
    if (!workspace.contains(real)) {
        throw new AgentError('forbidden_path', 'Path escapes workspace', { path: input });
    }
    return real;
}

export function encodeWriteBytes(type: 'text' | 'binary', content: string): Buffer {
    if (type === 'text') return Buffer.from(content, 'utf8');
    return decodeBase64(content);
}

export async function statWorkspaceFile(
    workspace: Workspace,
    input: string,
): Promise<FsStatResult> {
    const located = await workspace.resolve(input);
    const info = await lstatOrThrow(located.absolute, input);
    if (info.isSymbolicLink()) {
        await assertLinkStaysInside(workspace, located.absolute, input);
        let followed: Stats;
        try {
            followed = await stat(located.absolute);
        } catch (error) {
            throw mapFsError(error, input);
        }
        return toStat(followed, true);
    }
    return toStat(info, false);
}

export async function listWorkspaceDirectory(
    workspace: Workspace,
    input: string,
): Promise<FsListResult> {
    const located = await workspace.resolve(input);
    const info = await lstatOrThrow(located.absolute, input);
    if (!(await isDirectory(info, located.absolute, input, workspace))) {
        throw new AgentError('not_a_directory', 'Not a directory', { path: input });
    }
    let names: string[];
    try {
        names = await readdir(located.absolute);
    } catch (error) {
        throw mapFsError(error, input);
    }
    const files: FsListResult['files'] = [];
    for (const name of names) {
        if (name === '.' || name === '..' || isHiveTempName(name)) continue;
        const child = path.join(located.absolute, name);
        let childInfo: Stats;
        try {
            childInfo = await lstat(child);
        } catch (error) {
            if (fsErrorCode(error) === 'ENOENT') continue;
            throw mapFsError(error, input);
        }
        files.push(await listEntry(workspace, child, name, childInfo));
    }
    return { files };
}

export async function renameWorkspacePath(
    workspace: Workspace,
    oldInput: string,
    newInput: string,
): Promise<FsOkResult> {
    const from = await workspace.resolve(oldInput);
    const to = await workspace.resolve(newInput);
    await lstatOrThrow(from.absolute, oldInput);
    if (from.relative === to.relative) return { ok: true };
    if (pathsOverlap(from.relative, to.relative)) {
        throw new AgentError('conflict', 'Source and target overlap', { path: newInput });
    }
    try {
        await lstat(to.absolute);
        throw new AgentError('already_exists', 'Already exists', { path: newInput });
    } catch (error) {
        if (error instanceof AgentError) throw error;
        if (fsErrorCode(error) !== 'ENOENT') throw mapFsError(error, newInput);
    }
    await assertParentDirectory(workspace, to.absolute, newInput);
    try {
        await rename(from.absolute, to.absolute);
    } catch (error) {
        throw mapFsError(error, oldInput);
    }
    return { ok: true };
}

export async function copyWorkspacePath(
    workspace: Workspace,
    sourceInput: string,
    targetInput: string,
    recursive: boolean,
    overwrite: boolean,
): Promise<FsOkResult> {
    const source = await workspace.resolve(sourceInput);
    const target = await workspace.resolve(targetInput);
    const sourceInfo = await lstatOrThrow(source.absolute, sourceInput);
    if (source.relative === target.relative || pathsOverlap(source.relative, target.relative)) {
        throw new AgentError('conflict', 'Source and target overlap', { path: targetInput });
    }
    if (sourceInfo.isDirectory() && !sourceInfo.isSymbolicLink() && !recursive) {
        throw new AgentError('conflict', 'Directory copy requires recursive', {
            path: sourceInput,
        });
    }
    const targetExists = await exists(target.absolute);
    if (targetExists && !overwrite) {
        throw new AgentError('already_exists', 'Already exists', { path: targetInput });
    }
    if (targetExists && overwrite) {
        await removeExisting(target.absolute, targetInput);
    }
    await assertParentDirectory(workspace, target.absolute, targetInput);
    await copyEntry(source.absolute, target.absolute, sourceInfo, sourceInput);
    return { ok: true };
}

export async function removeWorkspacePath(
    workspace: Workspace,
    input: string,
    recursive: boolean,
): Promise<FsOkResult> {
    const located = await workspace.resolve(input, { followFinal: false });
    if (located.relative === '') {
        throw new AgentError('conflict', 'Cannot remove workspace root', { path: input });
    }
    let info: Stats;
    try {
        info = await lstat(located.absolute);
    } catch (error) {
        if (fsErrorCode(error) === 'ENOENT') return { ok: true };
        throw mapFsError(error, input);
    }
    if (info.isSymbolicLink()) {
        try {
            await unlink(located.absolute);
        } catch (error) {
            if (fsErrorCode(error) === 'ENOENT') return { ok: true };
            throw mapFsError(error, input);
        }
        return { ok: true };
    }
    if (info.isDirectory()) {
        const names = await readdir(located.absolute);
        if (names.length > 0 && !recursive) {
            throw new AgentError('conflict', 'Directory is not empty', { path: input });
        }
        try {
            await rm(located.absolute, { recursive: true, force: true });
        } catch (error) {
            throw mapFsError(error, input);
        }
        return { ok: true };
    }
    try {
        await unlink(located.absolute);
    } catch (error) {
        if (fsErrorCode(error) === 'ENOENT') return { ok: true };
        throw mapFsError(error, input);
    }
    return { ok: true };
}

export async function makeWorkspaceDirectory(
    workspace: Workspace,
    input: string,
): Promise<FsOkResult> {
    const located = await workspace.resolve(input);
    if (located.relative === '') return { ok: true };
    try {
        const existing = await lstat(located.absolute);
        if (await isDirectory(existing, located.absolute, input, workspace)) return { ok: true };
        throw new AgentError('not_a_directory', 'Not a directory', { path: input });
    } catch (error) {
        if (error instanceof AgentError) throw error;
        if (fsErrorCode(error) !== 'ENOENT') throw mapFsError(error, input);
    }
    try {
        await mkdir(located.absolute, { recursive: true });
    } catch (error) {
        if (fsErrorCode(error) === 'EEXIST') {
            const again = await lstat(located.absolute);
            if (again.isDirectory()) return { ok: true };
            throw new AgentError('not_a_directory', 'Not a directory', { path: input });
        }
        throw mapFsError(error, input);
    }
    return { ok: true };
}

async function copyEntry(
    source: string,
    target: string,
    info: Stats,
    input: string,
): Promise<void> {
    try {
        if (info.isSymbolicLink()) {
            await symlink(await readlink(source), target);
            return;
        }
        if (info.isDirectory()) {
            await mkdir(target);
            const names = await readdir(source);
            for (const name of names) {
                const childSource = path.join(source, name);
                const childInfo = await lstat(childSource);
                await copyEntry(childSource, path.join(target, name), childInfo, input);
            }
            return;
        }
        await copyFile(source, target);
    } catch (error) {
        throw mapFsError(error, input);
    }
}

async function removeExisting(absolute: string, input: string): Promise<void> {
    try {
        const info = await lstat(absolute);
        if (info.isSymbolicLink() || !info.isDirectory()) {
            await unlink(absolute);
            return;
        }
        await rm(absolute, { recursive: true, force: true });
    } catch (error) {
        if (fsErrorCode(error) === 'ENOENT') return;
        throw mapFsError(error, input);
    }
}

async function assertParentDirectory(
    workspace: Workspace,
    absolute: string,
    input: string,
): Promise<void> {
    const parent = path.dirname(absolute);
    let info: Stats;
    try {
        info = await lstat(parent);
    } catch (error) {
        throw mapFsError(error, input);
    }
    if (!(await isDirectory(info, parent, input, workspace))) {
        throw new AgentError('not_a_directory', 'Not a directory', { path: input });
    }
}

async function listEntry(
    workspace: Workspace,
    absolute: string,
    name: string,
    info: Stats,
): Promise<{ name: string; type: FileKind; isSymlink: boolean }> {
    if (!info.isSymbolicLink()) {
        return { name, type: info.isDirectory() ? 'directory' : 'file', isSymlink: false };
    }
    try {
        const real = await realpath(absolute);
        if (!workspace.contains(real)) return { name, type: 'file', isSymlink: true };
        const followed = await stat(absolute);
        return {
            name,
            type: followed.isDirectory() ? 'directory' : 'file',
            isSymlink: true,
        };
    } catch {
        return { name, type: 'file', isSymlink: true };
    }
}

async function isDirectory(
    info: Stats,
    absolute: string,
    input: string,
    workspace: Workspace,
): Promise<boolean> {
    if (info.isDirectory()) return true;
    if (!info.isSymbolicLink()) return false;
    await assertLinkStaysInside(workspace, absolute, input);
    try {
        const followed = await stat(absolute);
        return followed.isDirectory();
    } catch (error) {
        throw mapFsError(error, input);
    }
}

async function assertLinkStaysInside(
    workspace: Workspace,
    absolute: string,
    input: string,
): Promise<void> {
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
    } catch (error) {
        if (error instanceof AgentError) throw error;
        throw mapFsError(error, input);
    }
}

async function lstatOrThrow(absolute: string, input: string): Promise<Stats> {
    try {
        return await lstat(absolute);
    } catch (error) {
        throw mapFsError(error, input);
    }
}

async function exists(absolute: string): Promise<boolean> {
    try {
        await lstat(absolute);
        return true;
    } catch (error) {
        if (fsErrorCode(error) === 'ENOENT') return false;
        throw error;
    }
}

/** True when one path contains the other. The same path is not an overlap. */
function pathsOverlap(source: string, target: string): boolean {
    if (source === target) return false;
    if (source === '' || target === '') return true;
    return target.startsWith(`${source}/`) || source.startsWith(`${target}/`);
}

/** Deletes leftover atomic-write files under the workspace. Does not follow symlinks. */
export async function removeStaleHiveTemps(root: string): Promise<void> {
    await removeTempsIn(root);
}

async function removeTempsIn(directory: string): Promise<void> {
    let names: string[];
    try {
        names = await readdir(directory);
    } catch {
        return;
    }
    for (const name of names) {
        if (name === 'node_modules') continue;
        const absolute = path.join(directory, name);
        let info: Stats;
        try {
            info = await lstat(absolute);
        } catch {
            continue;
        }
        if (isHiveTempName(name)) {
            if (info.isDirectory() && !info.isSymbolicLink()) {
                await rm(absolute, { recursive: true, force: true }).catch(() => undefined);
            } else {
                await unlink(absolute).catch(() => undefined);
            }
            continue;
        }
        if (info.isDirectory() && !info.isSymbolicLink()) await removeTempsIn(absolute);
    }
}

function toStat(info: Stats, isSymlink: boolean): FsStatResult {
    return {
        type: info.isDirectory() ? 'directory' : 'file',
        isSymlink,
        size: info.size,
        mtime: Math.round(info.mtimeMs),
        ctime: Math.round(info.ctimeMs),
        atime: Math.round(info.atimeMs),
    };
}
