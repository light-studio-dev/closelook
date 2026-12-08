import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'bun:test';

import { AgentError } from '../src/errors';
import { copyWorkspacePath, removeWorkspacePath, renameWorkspacePath } from '../src/files';
import { Workspace } from '../src/paths';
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
            const same = await rejection(() => renameWorkspacePath(workspace, 'dir', 'dir'));
            expect((same as AgentError).reason).toBe('conflict');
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

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
    try {
        await run();
    } catch (error) {
        return error;
    }
    throw new Error('expected the call to fail');
}
