import { describe, expect, test } from 'bun:test';
import { readdir } from 'node:fs/promises';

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

    test('a new terminal takes the place of one that nobody uses any more', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                // Each page load of the editor opens a terminal and never closes it.
                const refused: number[] = [];
                for (let load = 1; load <= 12; load += 1) {
                    const client = await connect(agent.port, token);
                    const created = await client.call('pty.create', {});
                    if (created.error !== undefined) refused.push(load);
                    else await client.call('pty.open', { id: asRecord(created.result).id });
                    client.close();
                }
                expect(refused).toEqual([]);
            });
        });
    }, 15_000);

    test('gives up the terminal that was left first, but none that is open', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const first = await connect(agent.port, token);
                const ids: unknown[] = [];
                for (let index = 0; index < 8; index += 1) {
                    ids.push(asRecord((await first.call('pty.create', {})).result).id);
                }
                first.close();

                const second = await connect(agent.port, token);
                expect((await second.call('pty.open', { id: ids[0] })).error).toBeUndefined();
                const start = Date.now();
                let created = await second.call('pty.create', {});
                // The agent may not have seen the first connection close yet.
                while (created.error !== undefined && Date.now() - start < 3000) {
                    created = await second.call('pty.create', {});
                }
                expect(created.error).toBeUndefined();
                expect((await second.call('pty.open', { id: ids[0] })).error).toBeUndefined();
                const gone = await second.call('pty.open', { id: ids[1] });
                expectError(gone, AGENT_ERROR_CODE.notFound, 'not_found');
                expect((await second.call('pty.open', { id: ids[2] })).error).toBeUndefined();
                second.close();
            });
        });
    }, 15_000);

    test('a terminal asked for just before the connection closed keeps no place', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                let answered = 0;
                for (let load = 0; load < 8; load += 1) {
                    const client = await connect(agent.port, token);
                    // The saves keep the terminal waiting until the connection is gone.
                    const saves = Array.from({ length: 100 }, (_, index) =>
                        client.call(
                            'fs.write',
                            {
                                path: `${String(load)}-${String(index)}`,
                                type: 'text',
                                content: 'x',
                            },
                            500,
                        ),
                    );
                    const created = client.call('pty.create', {}, 500).then(() => {
                        answered += 1;
                    });
                    void Promise.allSettled([...saves, created]);
                    await saves[0];
                    client.close();
                }
                const start = Date.now();
                while ((await readdir(dir)).length < 800 && Date.now() - start < 5000) {
                    await pause(20);
                }
                await pause(100);
                expect(answered).toBe(0);
                const client = await connect(agent.port, token);
                expect((await client.call('pty.create', {})).error).toBeUndefined();
                client.close();
            });
        });
    }, 15_000);

    test('a terminal survives a lost connection', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const first = await connect(agent.port, token);
                const id = asRecord((await first.call('pty.create', {})).result).id;
                await first.call('pty.open', { id });
                await first.call('pty.write', { id, data: 'KEPT=yes; echo set-$KEPT\n' });
                await waitFor(first, id, 'set-yes');
                first.close();

                const second = await connect(agent.port, token);
                expect((await second.call('pty.open', { id })).error).toBeUndefined();
                await second.call('pty.write', { id, data: 'echo still-$KEPT\n' });
                await waitFor(second, id, 'still-yes');
                second.close();
            });
        });
    }, 15_000);
});

function connect(port: number, token: string): Promise<AgentClient> {
    return AgentClient.connect(
        `ws://127.0.0.1:${String(port)}/_agent?token=${encodeURIComponent(token)}`,
    );
}

function pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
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
