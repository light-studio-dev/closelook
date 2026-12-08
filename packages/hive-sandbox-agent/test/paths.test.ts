import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, test } from 'bun:test';

import { AGENT_ERROR_CODE } from '@onlook/hive-sandbox-contract';

import { AgentError } from '../src/errors';
import { isExcluded, normalizeRelative, Workspace } from '../src/paths';
import { withWorkspace } from './helpers';

const root = '/workspace';

describe('normalizeRelative', () => {
    test('strips the workspace prefix, a leading slash, and ./', () => {
        expect(normalizeRelative('src/app/page.tsx', root)).toBe('src/app/page.tsx');
        expect(normalizeRelative('./src/app/page.tsx', root)).toBe('src/app/page.tsx');
        expect(normalizeRelative('/workspace/src/app/page.tsx', root)).toBe('src/app/page.tsx');
        expect(normalizeRelative('/src/a.tsx', root)).toBe('src/a.tsx');
        expect(normalizeRelative('/workspace', root)).toBe('');
        expect(normalizeRelative('', root)).toBe('');
        expect(normalizeRelative('.', root)).toBe('');
        expect(normalizeRelative('src\\app\\page.tsx', root)).toBe('src/app/page.tsx');
        expect(normalizeRelative('src//app///page.tsx', root)).toBe('src/app/page.tsx');
    });

    test('keeps a .. that stays inside and rejects one that leaves', () => {
        expect(normalizeRelative('src/../page.tsx', root)).toBe('page.tsx');
        expect(normalizeRelative('foo/bar/../baz', root)).toBe('foo/baz');
        expect(() => normalizeRelative('../etc/passwd', root)).toThrow(AgentError);
        expect(() => normalizeRelative('/workspace/../../etc/passwd', root)).toThrow(AgentError);
        expect(() => normalizeRelative('foo/../../etc/passwd', root)).toThrow(AgentError);
        expect(() => normalizeRelative('..\\..\\etc\\passwd', root)).toThrow(AgentError);
    });

    test('rejects a NUL byte as invalid params', () => {
        try {
            normalizeRelative('src/\0page.tsx', root);
            throw new Error('expected throw');
        } catch (error) {
            expect(error).toBeInstanceOf(AgentError);
            expect((error as AgentError).reason).toBe('invalid_params');
            expect((error as AgentError).toErrorObject().code).toBe(AGENT_ERROR_CODE.invalidParams);
        }
    });
});

describe('isExcluded', () => {
    test('matches the token, a prefix, and any segment', () => {
        const excludes = ['node_modules', '.git', '.next', 'public/onlook-preload-script.js'];
        expect(isExcluded('node_modules', excludes)).toBe(true);
        expect(isExcluded('node_modules/pkg/index.js', excludes)).toBe(true);
        expect(isExcluded('packages/a/node_modules/x.js', excludes)).toBe(true);
        expect(isExcluded('.git/config', excludes)).toBe(true);
        expect(isExcluded('src/.next/cache', excludes)).toBe(true);
        expect(isExcluded('public/onlook-preload-script.js', excludes)).toBe(true);
        expect(isExcluded('node_modules.txt', excludes)).toBe(false);
        expect(isExcluded('src/app/page.tsx', excludes)).toBe(false);
    });
});

describe('Workspace symlink confinement', () => {
    test('rejects a symlink whose target is outside the workspace', async () => {
        await withWorkspace(async (dir) => {
            const workspace = await Workspace.open(dir);
            await symlink('/etc/passwd', path.join(dir, 'escape'));
            let thrown: unknown;
            try {
                await workspace.resolve('escape');
            } catch (error) {
                thrown = error;
            }
            expect(thrown).toBeInstanceOf(AgentError);
            expect((thrown as AgentError).reason).toBe('forbidden_path');
        });
    });

    test('allows a symlink that stays inside', async () => {
        await withWorkspace(async (dir) => {
            const workspace = await Workspace.open(dir);
            await mkdir(path.join(dir, 'nested'));
            await writeFile(path.join(dir, 'nested', 'a.txt'), 'hi');
            await symlink(path.join(dir, 'nested', 'a.txt'), path.join(dir, 'link'));
            const located = await workspace.resolve('link');
            expect(located.relative).toBe('link');
        });
    });
});
