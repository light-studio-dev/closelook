import { chmod, lstat, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, test } from 'bun:test';

import { buildArchive } from '../src/archive';
import { AgentError } from '../src/errors';
import {
    copyWorkspacePath,
    listWorkspaceDirectory,
    removeStaleHiveTemps,
    removeWorkspacePath,
    renameWorkspacePath,
    writeWorkspaceFile,
} from '../src/files';
import { Workspace } from '../src/paths';
import { WatchHub } from '../src/watch';
import { withWorkspace } from './helpers';

describe('copy and rename overlap', () => {
    test('copy onto an ancestor does not delete the source', async () => {
        await withWorkspace(async (dir) => {
            const workspace = await Workspace.open(dir);
            await mkdir(path.join(dir, 'dir', 'sub'), { recursive: true });
            await writeFile(path.join(dir, 'dir', 'sub', 'a.txt'), 'keep');
            const error = await rejection(() =>
                copyWorkspacePath(workspace, 'dir/sub', 'dir', true, true),
            );
            expect(error).toBeInstanceOf(AgentError);
            expect((error as AgentError).reason).toBe('conflict');
            expect(await readFile(path.join(dir, 'dir', 'sub', 'a.txt'), 'utf8')).toBe('keep');
        });
    });

    test('rename into a parent or child is rejected', async () => {
        await withWorkspace(async (dir) => {
            const workspace = await Workspace.open(dir);
            await mkdir(path.join(dir, 'dir', 'child'), { recursive: true });
            await writeFile(path.join(dir, 'dir', 'child', 'a.txt'), 'keep');
            const intoChild = await rejection(() =>
                renameWorkspacePath(workspace, 'dir', 'dir/child'),
            );
            expect((intoChild as AgentError).reason).toBe('conflict');
            const ontoParent = await rejection(() =>
                renameWorkspacePath(workspace, 'dir/child', 'dir'),
            );
            expect((ontoParent as AgentError).reason).toBe('conflict');
            expect((await renameWorkspacePath(workspace, 'dir', 'dir')).ok).toBe(true);
            expect(await readFile(path.join(dir, 'dir', 'child', 'a.txt'), 'utf8')).toBe('keep');
        });
    });
});

describe('remove', () => {
    test('unlinks a symlink that points outside the workspace', async () => {
        await withWorkspace(async (dir) => {
            const workspace = await Workspace.open(dir);
            await symlink('/etc/passwd', path.join(dir, 'escape'));
            expect((await removeWorkspacePath(workspace, 'escape', false)).ok).toBe(true);
            const gone = await rejection(() => readFile(path.join(dir, 'escape'), 'utf8'));
            expect(gone).toBeInstanceOf(Error);
            expect(await readFile('/etc/passwd', 'utf8')).toContain('root');
        });
    });
});

describe('write', () => {
    test('writes through an internal symlink and the watch names the real file', async () => {
        await withWorkspace(async (dir) => {
            const workspace = await Workspace.open(dir);
            await writeFile(path.join(dir, 'real.txt'), 'old');
            await symlink('real.txt', path.join(dir, 'link'));
            const hub = new WatchHub({
                workspace,
                polling: true,
                pollMs: 40,
                native: false,
            });
            const events: { type: string; paths: string[] }[] = [];
            try {
                await hub.add('s1', '.', true, [], (event) => {
                    events.push({ type: event.type, paths: [...event.paths] });
                });
                expect(
                    (await writeWorkspaceFile(workspace, 'link', Buffer.from('newer'), true)).ok,
                ).toBe(true);
                expect((await lstat(path.join(dir, 'link'))).isSymbolicLink()).toBe(true);
                expect(await readFile(path.join(dir, 'real.txt'), 'utf8')).toBe('newer');
                const change = await waitFor(events, 'change', 'real.txt');
                expect(change.paths).toContain('real.txt');
                expect(change.paths).not.toContain('link');
                expect(
                    events.some((event) => event.paths.some((file) => file.includes('hive-tmp'))),
                ).toBe(false);
            } finally {
                hub.closeAll();
            }
        });
    });

    test('a dangling symlink that points outside is forbidden', async () => {
        await withWorkspace(async (dir) => {
            const workspace = await Workspace.open(dir);
            await symlink('/no/such/outside', path.join(dir, 'dangling'));
            const error = await rejection(() =>
                writeWorkspaceFile(workspace, 'dangling', Buffer.from('x'), true),
            );
            expect(error).toBeInstanceOf(AgentError);
            expect((error as AgentError).reason).toBe('forbidden_path');
        });
    });

    test('keeps the existing file mode', async () => {
        await withWorkspace(async (dir) => {
            const workspace = await Workspace.open(dir);
            const file = path.join(dir, 'script.sh');
            await writeFile(file, 'echo hi\n');
            await chmod(file, 0o755);
            expect(
                (await writeWorkspaceFile(workspace, 'script.sh', Buffer.from('echo yo\n'), true))
                    .ok,
            ).toBe(true);
            expect((await stat(file)).mode & 0o777).toBe(0o755);
        });
    });
});

describe('hive temp files', () => {
    test('leaves a user file named notes.hive-tmp in place', async () => {
        await withWorkspace(async (dir) => {
            await writeFile(path.join(dir, 'notes.hive-tmp'), 'mine');
            await mkdir(path.join(dir, 'node_modules'), { recursive: true });
            await writeFile(path.join(dir, 'node_modules', '.pkg.0123456789ab.hive-tmp'), 'dep');
            await writeFile(path.join(dir, '.page.0123456789ab.hive-tmp'), 'stale');
            await removeStaleHiveTemps(dir);
            expect(await readFile(path.join(dir, 'notes.hive-tmp'), 'utf8')).toBe('mine');
            expect(
                await readFile(
                    path.join(dir, 'node_modules', '.pkg.0123456789ab.hive-tmp'),
                    'utf8',
                ),
            ).toBe('dep');
            const gone = await rejection(() =>
                readFile(path.join(dir, '.page.0123456789ab.hive-tmp'), 'utf8'),
            );
            expect(gone).toBeInstanceOf(Error);
        });
    });

    test('startup deletes them, and list and archive hide them', async () => {
        await withWorkspace(async (dir) => {
            await mkdir(path.join(dir, 'nested'), { recursive: true });
            await writeFile(path.join(dir, 'keep.txt'), 'keep');
            await writeFile(path.join(dir, 'nested', '.keep.abcdef012345.hive-tmp'), 'stale');
            const workspace = await Workspace.open(dir);
            const listed = await listWorkspaceDirectory(workspace, 'nested');
            expect(listed.files.map((entry) => entry.name)).not.toContain(
                '.keep.abcdef012345.hive-tmp',
            );
            const built = await buildArchive(workspace, '', [], 1024);
            expect(gunzipSync(built.gzip).toString('utf8')).not.toContain('hive-tmp');
            expect(gunzipSync(built.gzip).toString('utf8')).toContain('keep.txt');
            await removeStaleHiveTemps(workspace.root);
            const gone = await rejection(() =>
                readFile(path.join(dir, 'nested', '.keep.abcdef012345.hive-tmp'), 'utf8'),
            );
            expect(gone).toBeInstanceOf(Error);
            expect(await readFile(path.join(dir, 'keep.txt'), 'utf8')).toBe('keep');
        });
    });
});

async function waitFor(
    events: { type: string; paths: string[] }[],
    type: string,
    filePath: string,
): Promise<{ type: string; paths: string[] }> {
    const start = Date.now();
    for (;;) {
        const found = events.find((event) => event.type === type && event.paths.includes(filePath));
        if (found !== undefined) return found;
        if (Date.now() - start > 500) {
            throw new Error(`no ${type} for ${filePath}: ${JSON.stringify(events)}`);
        }
        await new Promise((resolve) => {
            setTimeout(resolve, 15);
        });
    }
}

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
    try {
        await run();
    } catch (error) {
        return error;
    }
    throw new Error('expected the call to fail');
}
