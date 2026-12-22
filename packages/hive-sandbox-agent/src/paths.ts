import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import { AgentError } from './errors';

/**
 * Workspace-relative paths, spec section 10.1.
 *
 * `..` is resolved lexically. A result that would leave the workspace is
 * `forbidden_path`. A `..` that stays inside (`src/../page.tsx` → `page.tsx`)
 * is kept. A symlink whose target leaves the workspace is rejected later,
 * when the path is opened.
 */
export function normalizeRelative(input: string, workspaceRoot: string): string {
    if (input.includes('\0')) {
        throw new AgentError('invalid_params', 'Path contains a NUL byte', { path: input });
    }

    let text = input.replaceAll('\\', '/').replace(/\/+/g, '/');
    while (text.startsWith('./')) text = text.slice(2);

    const rootPosix = workspaceRoot.replaceAll('\\', '/').replace(/\/+$/, '');
    if (rootPosix !== '' && (text === rootPosix || text === `${rootPosix}/`)) {
        return '';
    }
    if (rootPosix !== '' && text.startsWith(`${rootPosix}/`)) {
        text = text.slice(rootPosix.length + 1);
    } else if (text.startsWith('/')) {
        text = text.slice(1);
    }

    if (text === '' || text === '.' || text === './') return '';
    if (text.endsWith('/')) text = text.slice(0, -1);

    const segments: string[] = [];
    for (const segment of text.split('/')) {
        if (segment === '' || segment === '.') continue;
        if (segment === '..') {
            const parent = segments.pop();
            if (parent === undefined) {
                throw new AgentError('forbidden_path', 'Path escapes workspace', { path: input });
            }
            continue;
        }
        segments.push(segment);
    }
    return segments.join('/');
}

/** True when `candidate` is `root` or a path under it. Both are filesystem paths. */
export function isInsideRoot(root: string, candidate: string): boolean {
    const relative = path.relative(path.resolve(root), path.resolve(candidate));
    if (relative === '') return true;
    if (path.isAbsolute(relative)) return false;
    return !relative.split(path.sep).includes('..');
}

/**
 * Names the agent creates for an atomic write: `.{basename}.{12 hex}.hive-tmp`.
 * A user file such as `notes.hive-tmp` does not match.
 */
const HIVE_TEMP_NAME = /^\..+\.[0-9a-f]{12}\.hive-tmp$/;

export function isHiveTempName(name: string): boolean {
    return HIVE_TEMP_NAME.test(name);
}

export function toFsPath(root: string, relative: string): string {
    if (relative === '') return root;
    return path.join(root, ...relative.split('/'));
}

/**
 * Exclude tokens match the workspace-relative path, a `token/` prefix,
 * or (for a token with no slash) any path segment. Spec section 10.2.
 */
export function isExcluded(relativePath: string, excludes: readonly string[]): boolean {
    const normalized = excludeToken(relativePath);
    if (normalized === null) return false;
    const segments = normalized.split('/');
    for (const exclude of excludes) {
        const token = excludeToken(exclude);
        if (token === null) continue;
        if (normalized === token || normalized.startsWith(`${token}/`)) return true;
        if (!token.includes('/') && segments.includes(token)) return true;
    }
    return false;
}

function excludeToken(value: string): string | null {
    const collapsed = value.replaceAll('\\', '/').replace(/\/+/g, '/').replace(/^\.\//, '');
    const trimmed = collapsed.replace(/^\/+|\/+$/g, '');
    if (trimmed === '' || trimmed === '.') return null;
    return trimmed;
}

export class Workspace {
    readonly root: string;

    private constructor(root: string) {
        this.root = root;
    }

    static async open(dir: string): Promise<Workspace> {
        let root: string;
        try {
            root = await realpath(dir);
        } catch {
            throw new Error(`Workspace does not exist: ${dir}`);
        }
        const info = await stat(root);
        if (!info.isDirectory()) {
            throw new Error(`Workspace is not a directory: ${dir}`);
        }
        if (root === path.parse(root).root) {
            throw new Error('Refusing to use the filesystem root as the workspace');
        }
        return new Workspace(root);
    }

    relative(input: string): string {
        return normalizeRelative(input, this.root);
    }

    abs(relative: string): string {
        return toFsPath(this.root, relative);
    }

    contains(candidate: string): boolean {
        return isInsideRoot(this.root, candidate);
    }

    /**
     * Lexical confinement, then the nearest existing ancestor's real path.
     * A symlink under the workspace that points outside fails here.
     * `followFinal: false` checks only the parent, so a symlink can be unlinked
     * without following it out of the workspace.
     */
    async resolve(
        input: string,
        options?: { followFinal?: boolean },
    ): Promise<{ relative: string; absolute: string }> {
        const relative = this.relative(input);
        const lexical = this.abs(relative);
        const followFinal = options?.followFinal !== false;
        if (!followFinal && relative !== '') {
            const parent = path.dirname(lexical);
            await this.assertContained(parent, input);
            const realParent = await realpath(parent);
            if (!this.contains(realParent)) {
                throw new AgentError('forbidden_path', 'Path escapes workspace', { path: input });
            }
            return { relative, absolute: path.join(realParent, path.basename(lexical)) };
        }
        await this.assertContained(lexical, input);
        return { relative, absolute: lexical };
    }

    private async assertContained(absolute: string, input: string): Promise<void> {
        if (!this.contains(absolute)) {
            throw new AgentError('forbidden_path', 'Path escapes workspace', { path: input });
        }
        let current = absolute;
        for (;;) {
            try {
                const real = await realpath(current);
                if (!this.contains(real)) {
                    throw new AgentError('forbidden_path', 'Path escapes workspace', {
                        path: input,
                    });
                }
                return;
            } catch (error) {
                if (error instanceof AgentError) throw error;
                if (isEnoent(error)) {
                    const parent = path.dirname(current);
                    if (parent === current) {
                        throw new AgentError('forbidden_path', 'Path escapes workspace', {
                            path: input,
                        });
                    }
                    current = parent;
                    continue;
                }
                throw error;
            }
        }
    }
}

function isEnoent(error: unknown): boolean {
    return (
        typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
    );
}
