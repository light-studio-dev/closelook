import { describe, expect, test } from 'bun:test';
import path from 'node:path';

import { AgentClient, closeCode } from './client';
import { SANDBOX_ID, SECRET, sessionToken, withWorkspace } from './helpers';

const MAIN = path.join(import.meta.dir, '../src/main.ts');

describe('agent process', () => {
    test('takes the session secret from stdin', async () => {
        await withWorkspace(async (dir) => {
            const probe = Bun.serve({ port: 0, fetch: () => new Response('') });
            const port = probe.port ?? 0;
            await probe.stop(true);
            const agent = Bun.spawn(['bun', MAIN], {
                stdin: new Blob([`${SECRET}\n`]),
                stdout: 'pipe',
                env: {
                    PATH: process.env.PATH,
                    SANDBOX_ID,
                    SANDBOX_SESSION_SECRET_STDIN: '1',
                    SANDBOX_PREVIEW_HOST: '127.0.0.1',
                    SANDBOX_GATEWAY_PORT: String(port),
                    SANDBOX_WORKSPACE_DIR: dir,
                    SANDBOX_MANAGER_INTERNAL_URL: '',
                    SANDBOX_SETUP_COMMAND: 'true',
                    SANDBOX_DEV_COMMAND: 'sleep 60',
                },
            });
            try {
                const { value } = await agent.stdout.getReader().read();
                expect(new TextDecoder().decode(value)).toContain('listening on');
                const base = `ws://127.0.0.1:${String(port)}/_agent`;
                expect(await closeCode(`${base}?token=${sessionToken({}, 'other')}`)).toBe(4401);
                const client = await AgentClient.connect(`${base}?token=${sessionToken()}`);
                expect((await client.call('ping', {})).result).toEqual({ pong: true });
                client.close();
            } finally {
                agent.kill();
                await agent.exited;
            }
        });
    }, 15_000);
});
