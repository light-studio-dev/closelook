import { stat } from 'node:fs/promises';
import path from 'node:path';

import type { GitStatusResult } from '@onlook/hive-sandbox-contract';

import type { Workspace } from './paths';
import { AgentError } from './errors';
import { spawnShell } from './proc';
import { scrubEnv } from './scrub';

/** Far above the task-log tail. A truncated status must not look like a clean tree. */
const GIT_STATUS_CAP = 8 * 1024 * 1024;

/**
 * `git status --porcelain=v1 -z -uall`.
 * No `.git` is an empty list, not an error. Untracked directories are listed
 * as files (`-uall`). A rename contributes both paths.
 */
export async function gitStatus(
    workspace: Workspace,
    timeoutMs: number,
    cap = GIT_STATUS_CAP,
): Promise<GitStatusResult> {
    const gitPath = path.join(workspace.root, '.git');
    try {
        await stat(gitPath);
    } catch (error) {
        if (isEnoent(error)) return { changedFiles: [] };
        throw new AgentError('internal', 'Internal error');
    }
    const handle = spawnShell({
        command: 'git status',
        argv: ['git', '--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall'],
        cwd: workspace.root,
        env: scrubEnv(process.env),
        cap,
        timeoutMs,
    });
    const exitCode = await handle.exited;
    const output = handle.stdout.toString();
    if (handle.stdout.truncated) {
        throw new AgentError('command_failed', 'git status output truncated', {
            exitCode,
            output: handle.output.toString(),
        });
    }
    if (exitCode !== 0) {
        throw new AgentError('command_failed', 'git status failed', {
            exitCode,
            output: handle.output.toString(),
        });
    }
    return { changedFiles: parsePorcelainZ(output) };
}

/** Porcelain v1, NUL-terminated. Renames and copies are `XY old\\0new\\0`. */
export function parsePorcelainZ(raw: string): string[] {
    const files: string[] = [];
    const seen = new Set<string>();
    let index = 0;
    while (index + 3 <= raw.length) {
        const statusX = raw.charAt(index);
        const statusY = raw.charAt(index + 1);
        if (raw.charAt(index + 2) !== ' ') break;
        const end = raw.indexOf('\0', index + 3);
        if (end === -1) break;
        const paths = [raw.slice(index + 3, end)];
        index = end + 1;
        if (statusX === 'R' || statusX === 'C' || statusY === 'R' || statusY === 'C') {
            const second = raw.indexOf('\0', index);
            if (second === -1) break;
            paths.push(raw.slice(index, second));
            index = second + 1;
        }
        for (const filePath of paths) {
            if (filePath === '' || seen.has(filePath)) continue;
            seen.add(filePath);
            files.push(filePath);
        }
    }
    return files;
}

function isEnoent(error: unknown): boolean {
    return (
        typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
    );
}
