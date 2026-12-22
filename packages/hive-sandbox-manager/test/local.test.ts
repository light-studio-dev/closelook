import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { checkSettings, portProblem } from '../src/local';

const KEY = { SANDBOX_SERVICE_KEY: '0123456789abcdef' };

describe('settings for a local start', () => {
    test('say what is missing and how to add it', async () => {
        const dir = await mkdtemp(path.join(tmpdir(), 'hive-local-'));
        try {
            // A new key every time, ready to be copied.
            const keys = [1, 2].map(() => {
                try {
                    checkSettings({ SANDBOX_PROJECT_DIR: dir });
                } catch (error) {
                    return /^SANDBOX_SERVICE_KEY=([0-9a-f]{48})$/m.exec(String(error))?.[1];
                }
                return undefined;
            });
            expect(keys[0]).toBeString();
            expect(keys[0]).not.toBe(keys[1]);
            expect(() => checkSettings(KEY)).toThrow('SANDBOX_PROJECT_DIR=');
            expect(() => checkSettings({ ...KEY, SANDBOX_PROJECT_DIR: 'demo' })).toThrow(
                'full path',
            );
            const settings = { ...KEY, SANDBOX_PROJECT_DIR: dir };
            expect(() => checkSettings(settings)).toThrow('package.json is missing');
            await writeFile(path.join(dir, 'package.json'), '{}');
            expect(checkSettings(settings).projectDir).toBe(dir);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});

describe('port check', () => {
    test('names who is in the way', async () => {
        const program = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
        const port = program.port ?? 0;
        const problem = (containers: string[]) =>
            portProblem(port, 'SANDBOX_GATEWAY_PORT', containers);
        try {
            expect(await problem([])).toMatch(/used by another program.*SANDBOX_GATEWAY_PORT/);
            expect(await problem(['monorepo-db'])).toContain('used by the container monorepo-db');
            expect(await problem(['hive-sandbox-demo'])).toContain('hive-sandbox-demo');
            // Our own containers may hold it: they are replaced or stopped by the manager.
            expect(await problem(['hive-sandbox-manager'])).toBeNull();
            expect(await problem(['hive-sandbox-sbx01234567'])).toBeNull();
        } finally {
            await program.stop(true);
        }
        expect(await problem([])).toBeNull();
    });
});
