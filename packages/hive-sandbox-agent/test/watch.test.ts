import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Snap } from '../src/watch';
import { Workspace } from '../src/paths';
import { diffSnapshots, WatchHub } from '../src/watch';
import { withWorkspace } from './helpers';

function file(ino: number, mtimeMs: number): Snap {
    return { ino, dev: 1, size: 4, mtimeMs, kind: 'file' };
}

function directory(ino: number): Snap {
    return { ino, dev: 1, size: 0, mtimeMs: 1, kind: 'directory' };
}

describe('diffSnapshots', () => {
    test('emits one rename for a directory and does not list its children', () => {
        const prev = new Map<string, Snap>([
            ['sub', directory(1)],
            ['sub/a.txt', file(2, 10)],
        ]);
        const next = new Map<string, Snap>([
            ['sub2', directory(1)],
            ['sub2/a.txt', file(2, 10)],
        ]);
        expect(diffSnapshots(prev, next)).toEqual([{ type: 'rename', paths: ['sub', 'sub2'] }]);
    });

    test('does not call a reused inode a rename unless size and mtime match', () => {
        const reused = diffSnapshots(
            new Map<string, Snap>([['a.txt', file(7, 10)]]),
            new Map<string, Snap>([['b.txt', file(7, 50)]]),
        );
        expect(reused.some((event) => event.type === 'rename')).toBe(false);
        expect(reused).toContainEqual({ type: 'remove', paths: ['a.txt'] });
        expect(reused).toContainEqual({ type: 'add', paths: ['b.txt'] });

        const zero = diffSnapshots(
            new Map<string, Snap>([['a.txt', file(0, 10)]]),
            new Map<string, Snap>([['b.txt', file(0, 10)]]),
        );
        expect(zero.some((event) => event.type === 'rename')).toBe(false);

        expect(
            diffSnapshots(
                new Map<string, Snap>([['a.txt', file(7, 10)]]),
                new Map<string, Snap>([['b.txt', file(7, 10)]]),
            ),
        ).toEqual([{ type: 'rename', paths: ['a.txt', 'b.txt'] }]);
    });

    test('emits a separate change event per edited file', () => {
        const prev = new Map<string, Snap>([
            ['a.txt', file(1, 10)],
            ['b.txt', file(2, 10)],
        ]);
        const next = new Map<string, Snap>([
            ['a.txt', file(1, 20)],
            ['b.txt', file(2, 20)],
        ]);
        expect(diffSnapshots(prev, next)).toEqual([
            { type: 'change', paths: ['a.txt'] },
            { type: 'change', paths: ['b.txt'] },
        ]);
    });
});

describe('polling watch', () => {
    test('sees an in-container write within two poll intervals', async () => {
        await withWorkspace(async (dir) => {
            const workspace = await Workspace.open(dir);
            const pollMs = 40;
            const hub = new WatchHub({
                workspace,
                polling: true,
                pollMs,
                native: false,
            });
            const events: { type: string; paths: string[] }[] = [];
            try {
                await hub.add('s1', '.', true, [], (event) => {
                    events.push({ type: event.type, paths: [...event.paths] });
                });
                const started = Date.now();
                await writeFile(path.join(dir, 'a.txt'), 'one');
                const added = await waitFor(events, 'add', 'a.txt', pollMs * 2 + 500);
                expect(Date.now() - started).toBeLessThan(pollMs * 2 + 500);
                expect(added.paths).toContain('a.txt');

                await writeFile(path.join(dir, 'a.txt'), 'two-two');
                await waitFor(events, 'change', 'a.txt', pollMs * 2 + 500);

                await rename(path.join(dir, 'a.txt'), path.join(dir, 'b.txt'));
                await waitFor(events, 'rename', 'a.txt', pollMs * 2 + 500);

                await unlink(path.join(dir, 'b.txt'));
                await waitFor(events, 'remove', 'b.txt', pollMs * 2 + 500);
            } finally {
                hub.closeAll();
            }
        });
    });

    test('skips node_modules and .next without being asked', async () => {
        await withWorkspace(async (dir) => {
            await mkdir(path.join(dir, 'node_modules'), { recursive: true });
            await mkdir(path.join(dir, '.next'), { recursive: true });
            const workspace = await Workspace.open(dir);
            const hub = new WatchHub({
                workspace,
                polling: true,
                pollMs: 30,
                native: false,
            });
            const events: { type: string; paths: string[] }[] = [];
            try {
                await hub.add('s1', '.', true, [], (event) => {
                    events.push({ type: event.type, paths: [...event.paths] });
                });
                await writeFile(path.join(dir, 'node_modules', 'x.js'), 'skip');
                await writeFile(path.join(dir, '.next', 'cache'), 'skip');
                await writeFile(path.join(dir, 'keep.txt'), 'yes');
                await waitFor(events, 'add', 'keep.txt', 400);
                expect(
                    events.some((event) =>
                        event.paths.some(
                            (filePath) =>
                                filePath.includes('node_modules') || filePath.includes('.next'),
                        ),
                    ),
                ).toBe(false);
            } finally {
                hub.closeAll();
            }
        });
    });

    test('does not emit events under excludes', async () => {
        await withWorkspace(async (dir) => {
            await mkdir(path.join(dir, 'node_modules'));
            const workspace = await Workspace.open(dir);
            const hub = new WatchHub({
                workspace,
                polling: true,
                pollMs: 30,
                native: false,
            });
            const events: { type: string; paths: string[] }[] = [];
            try {
                await hub.add('s1', '.', true, ['node_modules'], (event) => {
                    events.push({ type: event.type, paths: [...event.paths] });
                });
                await writeFile(path.join(dir, 'node_modules', 'x.js'), 'skip');
                await writeFile(path.join(dir, 'keep.txt'), 'yes');
                await waitFor(events, 'add', 'keep.txt', 400);
                expect(
                    events.some((event) =>
                        event.paths.some((filePath) => filePath.includes('node_modules')),
                    ),
                ).toBe(false);
            } finally {
                hub.closeAll();
            }
        });
    });
});

describe('native watch', () => {
    test('does not watch the folders it hides', async () => {
        await withWorkspace(async (dir) => {
            const shown = path.join(dir, 'app', 'about');
            const hidden = path.join(dir, 'node_modules', 'pkg', 'dist');
            await mkdir(shown, { recursive: true });
            await mkdir(hidden, { recursive: true });
            const hub = new WatchHub({
                workspace: await Workspace.open(dir),
                polling: false,
                pollMs: 1000,
                native: true,
            });
            try {
                await hub.add('s1', '.', true, [], () => undefined);
                await Bun.sleep(300);
                const watched = await watchedInodes();
                expect(watched.has((await stat(shown)).ino)).toBe(true);
                expect(watched.has((await stat(hidden)).ino)).toBe(false);
            } finally {
                hub.closeAll();
            }
        });
    });

    test('follows folders that are created later', async () => {
        await withWorkspace(async (dir) => {
            const hub = new WatchHub({
                workspace: await Workspace.open(dir),
                polling: false,
                pollMs: 1000,
                native: true,
            });
            const events: { type: string; paths: string[] }[] = [];
            const folder = path.join(dir, 'lib', 'deep');
            try {
                await hub.add('s1', '.', true, [], (event) => {
                    events.push({ type: event.type, paths: [...event.paths] });
                });
                await mkdir(folder, { recursive: true });
                await writeFile(path.join(folder, 'a.txt'), '');
                await waitFor(events, 'add', 'lib/deep/a.txt', 2000);
                await writeFile(path.join(folder, 'a.txt'), 'changed');
                await waitFor(events, 'change', 'lib/deep/a.txt', 2000);
                await rm(path.join(dir, 'lib'), { recursive: true });
                await waitFor(events, 'remove', 'lib', 2000);
            } finally {
                hub.closeAll();
            }
        });
    });
});

/** Inodes of everything this process watches through inotify. */
async function watchedInodes(): Promise<Set<number>> {
    const found = new Set<number>();
    for (const fd of await readdir('/proc/self/fdinfo')) {
        const info = await readFile(`/proc/self/fdinfo/${fd}`, 'utf8').catch(() => '');
        for (const match of info.matchAll(/^inotify .*?ino:([0-9a-f]+)/gm)) {
            found.add(parseInt(match[1] ?? '', 16));
        }
    }
    return found;
}

async function waitFor(
    events: { type: string; paths: string[] }[],
    type: string,
    filePath: string,
    timeoutMs: number,
): Promise<{ type: string; paths: string[] }> {
    const start = Date.now();
    for (;;) {
        const found = events.find((event) => event.type === type && event.paths.includes(filePath));
        if (found !== undefined) return found;
        if (Date.now() - start > timeoutMs) {
            throw new Error(`no ${type} for ${filePath}: ${JSON.stringify(events)}`);
        }
        await new Promise((resolve) => {
            setTimeout(resolve, 15);
        });
    }
}
