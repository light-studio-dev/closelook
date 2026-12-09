import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'bun:test';

import { parsePorcelainZ } from '../src/git-status';
import { AgentClient } from './client';
import { withAgent, withWorkspace } from './helpers';

describe('git status', () => {
    test('parses porcelain paths, including a rename and an untracked file', () => {
        const raw =
            ' M kept.txt\0?? fresh.txt\0R  old.txt\0renamed.txt\0?? untracked/nested/file.txt\0';
        expect(parsePorcelainZ(raw)).toEqual([
            'kept.txt',
            'fresh.txt',
            'old.txt',
            'renamed.txt',
            'untracked/nested/file.txt',
        ]);
    });

    test('returns an array of paths, or an empty array when there is no .git', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await connect(agent.port, token);
                const empty = await client.call('git.status', {});
                expect(empty.result).toEqual({ changedFiles: [] });
                client.close();
            });

            git(dir, ['init', '-b', 'main']);
            git(dir, ['config', 'user.email', 'test@example.com']);
            git(dir, ['config', 'user.name', 'Test']);
            await writeFile(path.join(dir, 'kept.txt'), 'a\n');
            git(dir, ['add', 'kept.txt']);
            git(dir, ['commit', '-m', 'init']);
            await writeFile(path.join(dir, 'kept.txt'), 'b\n');
            await writeFile(path.join(dir, 'fresh.txt'), 'c\n');
            await mkdir(path.join(dir, 'untracked', 'nested'), { recursive: true });
            await writeFile(path.join(dir, 'untracked', 'nested', 'file.txt'), 'd\n');

            await withAgent(dir, async (agent, token) => {
                const client = await connect(agent.port, token);
                const status = await client.call('git.status', {});
                const changed = asRecord(status.result).changedFiles;
                expect(Array.isArray(changed)).toBe(true);
                expect(changed).toContain('kept.txt');
                expect(changed).toContain('fresh.txt');
                expect(changed).toContain('untracked/nested/file.txt');
                expect(changed).not.toContain('untracked/');
                client.close();
            });
        });
    });
});

function connect(port: number, token: string): Promise<AgentClient> {
    return AgentClient.connect(
        `ws://127.0.0.1:${String(port)}/_agent?token=${encodeURIComponent(token)}`,
    );
}

function git(dir: string, args: string[]): void {
    const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    if (result.status !== 0) {
        throw new Error(result.stderr || result.stdout || `git ${args.join(' ')} failed`);
    }
}

function asRecord(value: unknown): Record<string, unknown> {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return {};
}
