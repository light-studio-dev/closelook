import { describe, expect, test } from 'bun:test';

import { AGENT_ERROR_CODE } from '@onlook/hive-sandbox-contract';

import { AgentClient, expectError } from './client';
import { withAgent, withWorkspace } from './helpers';

const SECRET = 'super-secret-value';

describe('terminal', () => {
    test('reads a command, resizes, and hides the session secret', async () => {
        const previous = process.env.SANDBOX_SESSION_SECRET;
        process.env.SANDBOX_SESSION_SECRET = SECRET;
        try {
            await withWorkspace(async (dir) => {
                await withAgent(dir, async (agent, token) => {
                    const client = await connect(agent.port, token);
                    const created = await client.call('pty.create', { cols: 80, rows: 24 });
                    const id = asRecord(created.result).id;
                    const name = asRecord(created.result).name;
                    expect(typeof id).toBe('string');
                    expect(name).toBe('terminal');

                    await client.call('pty.open', { id });
                    await client.call('pty.write', { id, data: 'echo HELLO_PTY\n' });
                    await waitFor(client, id, 'HELLO_PTY');

                    expect(
                        (await client.call('pty.resize', { id, cols: 40, rows: 12 })).result,
                    ).toEqual({
                        ok: true,
                    });
                    await client.call('pty.write', { id, data: 'stty size\n' });
                    await waitFor(client, id, '12 40');

                    await client.call('pty.run', { id, data: 'echo RUN_OK' });
                    await waitFor(client, id, 'RUN_OK');

                    await client.call('pty.write', {
                        id,
                        data: 'printf "SECRET:%s" "$SANDBOX_SESSION_SECRET"\n',
                    });
                    await waitFor(client, id, 'SECRET:');
                    expect(textOf(client, id)).not.toContain(SECRET);

                    expect((await client.call('pty.kill', { id })).result).toEqual({ ok: true });
                    const missing = await client.call('pty.write', { id, data: 'echo no\n' });
                    expectError(missing, AGENT_ERROR_CODE.notFound, 'not_found');
                    client.close();
                });
            });
        } finally {
            if (previous === undefined) delete process.env.SANDBOX_SESSION_SECRET;
            else process.env.SANDBOX_SESSION_SECRET = previous;
        }
    }, 15_000);

    test('delivers the last shell line before pty.exit', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await connect(agent.port, token);
                const created = await client.call('pty.create', {});
                const id = asRecord(created.result).id;
                await client.call('pty.open', { id });
                await client.call('pty.write', { id, data: 'echo last-words; exit 7\n' });
                const start = Date.now();
                let outputAt = -1;
                let exitAt = -1;
                while (Date.now() - start < 5000 && (outputAt < 0 || exitAt < 0)) {
                    outputAt = client.events.findIndex(
                        (event) =>
                            event.method === 'pty.output' &&
                            event.params.id === id &&
                            String(event.params.data).includes('last-words'),
                    );
                    exitAt = client.events.findIndex(
                        (event) => event.method === 'pty.exit' && event.params.id === id,
                    );
                    if (outputAt < 0 || exitAt < 0) {
                        await new Promise((resolve) => {
                            setTimeout(resolve, 20);
                        });
                    }
                }
                expect(outputAt).toBeGreaterThanOrEqual(0);
                expect(exitAt).toBeGreaterThan(outputAt);
                const exit = client.events[exitAt];
                expect(exit?.params.exitCode).toBe(7);
                client.close();
            });
        });
    }, 15_000);

    test('notifies when the shell exits and frees the terminal slot', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await connect(agent.port, token);
                const created = await client.call('pty.create', {});
                const id = asRecord(created.result).id;
                await client.call('pty.open', { id });
                await client.call('pty.write', { id, data: 'exit\n' });
                const start = Date.now();
                let exit = client.events.find(
                    (event) => event.method === 'pty.exit' && event.params.id === id,
                );
                while (exit === undefined && Date.now() - start < 5000) {
                    await new Promise((resolve) => {
                        setTimeout(resolve, 30);
                    });
                    exit = client.events.find(
                        (event) => event.method === 'pty.exit' && event.params.id === id,
                    );
                }
                expect(exit).toBeDefined();
                expect(typeof exit?.params.exitCode).toBe('number');
                const ids: string[] = [];
                for (let index = 0; index < 8; index += 1) {
                    const next = await client.call('pty.create', {});
                    expect(next.error).toBeUndefined();
                    const nextId = asRecord(next.result).id;
                    expect(typeof nextId).toBe('string');
                    ids.push(String(nextId));
                }
                const overflow = await client.call('pty.create', {});
                expectError(overflow, AGENT_ERROR_CODE.conflict, 'conflict');
                for (const nextId of ids) {
                    await client.call('pty.kill', { id: nextId });
                }
                client.close();
            });
        });
    }, 15_000);
});

function connect(port: number, token: string): Promise<AgentClient> {
    return AgentClient.connect(
        `ws://127.0.0.1:${String(port)}/_agent?token=${encodeURIComponent(token)}`,
    );
}

function textOf(client: AgentClient, id: unknown): string {
    return client.events
        .filter((event) => event.method === 'pty.output' && event.params.id === id)
        .map((event) => String(event.params.data))
        .join('');
}

async function waitFor(client: AgentClient, id: unknown, needle: string): Promise<void> {
    const start = Date.now();
    for (;;) {
        if (textOf(client, id).includes(needle)) return;
        if (Date.now() - start > 5000) {
            throw new Error(
                `timed out waiting for ${needle}: ${JSON.stringify(textOf(client, id))}`,
            );
        }
        await new Promise((resolve) => {
            setTimeout(resolve, 30);
        });
    }
}

function asRecord(value: unknown): Record<string, unknown> {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return {};
}
