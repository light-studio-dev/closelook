import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { AGENT_ERROR_CODE } from '@onlook/hive-sandbox-contract';

import { inspectPid, spawnShell } from '../src/proc';
import { AgentClient, expectError } from './client';
import { withAgent, withWorkspace } from './helpers';

const SECRET = 'super-secret-value';

describe('commands', () => {
    test('returns output for exit 0 and command_failed for a non-zero exit', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await connect(agent.port, token);
                const ok = await client.call('exec.run', {
                    command: 'printf out; printf err >&2',
                });
                const result = asRecord(ok.result);
                expect(result.exitCode).toBe(0);
                expect(result.output).toContain('out');
                expect(result.output).toContain('err');

                const failed = await client.call('exec.run', {
                    command: 'printf nope; exit 9',
                });
                const error = expectError(failed, AGENT_ERROR_CODE.commandFailed, 'command_failed');
                expect(error.data?.exitCode).toBe(9);
                expect(error.data?.output).toContain('nope');
                client.close();
            });
        });
    });

    test('a slow command does not hold up the requests after it', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(
                dir,
                async (agent, token) => {
                    const client = await connect(agent.port, token);
                    // The hook makes `git status` take a second.
                    await client.call('exec.run', {
                        command: 'git init -q && git config core.fsmonitor "sleep 1; :"',
                    });
                    const slowRequests: [string, unknown][] = [
                        ['exec.run', { command: 'sleep 1' }],
                        ['git.status', {}],
                        ['task.setup', {}],
                        ['task.restart', { id: 'dev' }],
                    ];
                    for (const [method, params] of slowRequests) {
                        let finished = false;
                        const slow = client.call(method, params).finally(() => {
                            finished = true;
                        });
                        const saved = await client.call('fs.write', {
                            path: 'a.txt',
                            type: 'text',
                            content: method,
                        });
                        expect(saved.result).toEqual({ ok: true });
                        expect(`${method} finished first: ${String(finished)}`).toBe(
                            `${method} finished first: false`,
                        );
                        expect((await slow).error).toBeUndefined();
                    }
                    client.close();
                },
                { setupCommand: 'sleep 1', devCommand: 'sleep 5' },
            );
        });
    }, 15_000);

    test('a command sees every save that was sent before it', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await connect(agent.port, token);
                for (let index = 0; index < 50; index += 1) {
                    void client.call('fs.write', {
                        path: `file-${String(index)}`,
                        type: 'text',
                        content: 'x',
                    });
                }
                const listed = await client.call('exec.run', { command: 'ls | wc -l' });
                expect(String(asRecord(listed.result).output).trim()).toBe('50');
                client.close();
            });
        });
    });

    test('runs up to 16 commands at once and finishes the rest after them', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await connect(agent.port, token);
                // Each command reports how many are running together with it.
                const command = 'mkdir "run.$$"; ls -d run.* | wc -l; sleep 0.2; rmdir "run.$$"';
                const replies = await Promise.all(
                    Array.from({ length: 24 }, () => client.call('exec.run', { command }, 15_000)),
                );
                const together = replies.map((reply) => Number(asRecord(reply.result).output));
                expect(together.filter((count) => count > 0).length).toBe(24);
                expect(Math.max(...together)).toBeGreaterThan(1);
                expect(Math.max(...together)).toBeLessThanOrEqual(16);
                client.close();
            });
        });
    }, 20_000);

    test('keeps the error text when a megabyte of output comes right before it', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await connect(agent.port, token);
                // The output fits into the pipe, so the command is done at once.
                await writeFile(path.join(dir, 'big'), 'x'.repeat(1024 * 1024 - 4096));
                for (let round = 0; round < 5; round += 1) {
                    const failed = await client.call('exec.run', {
                        command: 'cat big; echo REAL-ERROR >&2; exit 1',
                    });
                    expect(failed.error?.data?.output?.trimEnd().endsWith('REAL-ERROR')).toBe(true);
                }
                client.close();
            });
        });
    });

    test('strips SANDBOX_SESSION_SECRET and times out with exit 124', async () => {
        const previous = process.env.SANDBOX_SESSION_SECRET;
        process.env.SANDBOX_SESSION_SECRET = SECRET;
        try {
            await withWorkspace(async (dir) => {
                await withAgent(dir, async (agent, token) => {
                    const client = await connect(agent.port, token);
                    const clean = await client.call('exec.run', {
                        command:
                            'if [ -n "$SANDBOX_SESSION_SECRET" ]; then printf LEAKED; else printf CLEAN; fi',
                    });
                    expect(asRecord(clean.result).output).toBe('CLEAN');

                    const timed = await client.call(
                        'exec.run',
                        { command: 'sleep 30', timeoutMs: 300 },
                        5000,
                    );
                    const error = expectError(
                        timed,
                        AGENT_ERROR_CODE.commandFailed,
                        'command_failed',
                    );
                    expect(error.data?.exitCode).toBe(124);
                    client.close();
                });
            });
        } finally {
            restoreSecret(previous);
        }
    });

    test('uses cwd, rejects a path outside the workspace, and caps output', async () => {
        await withWorkspace(async (dir) => {
            await mkdir(path.join(dir, 'sub'));
            await writeFile(path.join(dir, 'sub', 'note.txt'), 'inside\n');
            await withAgent(
                dir,
                async (agent, token) => {
                    const client = await connect(agent.port, token);
                    const nested = await client.call('exec.run', {
                        command: 'cat note.txt',
                        cwd: 'sub',
                    });
                    expect(asRecord(nested.result).output).toContain('inside');

                    const escaped = await client.call('exec.run', { command: 'true', cwd: '..' });
                    expectError(escaped, AGENT_ERROR_CODE.forbiddenPath, 'forbidden_path');

                    const huge = await client.call('exec.run', {
                        command: "printf '%2000s' '' | tr ' ' x",
                    });
                    const output = String(asRecord(huge.result).output);
                    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(128);
                    expect(output).toMatch(/^x+$/);
                    client.close();
                },
                { taskLogBytes: 128 },
            );
        });
    });

    test('kills the process tree on exec.kill and can restart', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await connect(agent.port, token);
                const spawned = await client.call('exec.spawn', {
                    command: "sleep 60 & echo $! > tree.pid; printf 'A\\n'; wait",
                });
                const processId = asRecord(spawned.result).processId;
                expect(typeof processId).toBe('string');
                await waitFor(async () => {
                    try {
                        const text = await readFile(path.join(dir, 'tree.pid'), 'utf8');
                        return Number(text.trim()) > 1;
                    } catch {
                        return false;
                    }
                }, 'child pid');
                const child = Number((await readFile(path.join(dir, 'tree.pid'), 'utf8')).trim());
                expect(inspectPid(child).alive).toBe(true);

                await waitFor(
                    () =>
                        client.events.some(
                            (event) =>
                                event.method === 'exec.output' &&
                                event.params.processId === processId &&
                                String(event.params.data).includes('A'),
                        ),
                    'first output',
                );
                const mark = client.events.length;
                const restarted = await client.call('exec.restart', { processId });
                expect(restarted.result).toEqual({ ok: true });
                await waitFor(() => {
                    const state = inspectPid(child);
                    return !state.alive && !state.zombie;
                }, 'child to exit after restart');
                await waitFor(
                    () =>
                        client.events
                            .slice(mark)
                            .some((event) => String(event.params.data).includes('A')),
                    'restarted output',
                );

                const killed = await client.call('exec.kill', { processId });
                expect(killed.result).toEqual({ ok: true });
                await waitFor(() => {
                    const state = inspectPid(child);
                    return !state.alive && !state.zombie;
                }, 'child to exit');
                const again = await client.call('exec.kill', { processId });
                expectError(again, AGENT_ERROR_CODE.notFound, 'not_found');
                client.close();
            });
        });
    }, 15_000);

    test('returns when a background job holds the pipes, and a setsid daemon does not block', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await connect(agent.port, token);
                const background = await client.call(
                    'exec.run',
                    { command: 'sleep 7790 & echo $!; echo done', timeoutMs: 2000 },
                    4000,
                );
                const output = String(asRecord(background.result).output);
                expect(asRecord(background.result).exitCode).toBe(0);
                expect(output).toContain('done');
                const child = Number(output.trim().split('\n')[0]);
                expect(child).toBeGreaterThan(1);
                // A normal shell exit does not kill the group, so the sleeper is still there.
                expect(inspectPid(child).alive).toBe(true);
                process.kill(child, 'SIGKILL');

                const daemon = await client.call(
                    'exec.run',
                    {
                        command:
                            "setsid -f sh -c 'echo $$ > daemon.pid; exec sleep 7790'; echo done",
                        timeoutMs: 2000,
                    },
                    4000,
                );
                expect(String(asRecord(daemon.result).output)).toContain('done');
                await waitFor(async () => {
                    try {
                        const text = await readFile(path.join(dir, 'daemon.pid'), 'utf8');
                        return Number(text.trim()) > 1;
                    } catch {
                        return false;
                    }
                }, 'daemon pid');
                const daemonPid = Number(
                    (await readFile(path.join(dir, 'daemon.pid'), 'utf8')).trim(),
                );
                expect(inspectPid(daemonPid).alive).toBe(true);
                process.kill(daemonPid, 'SIGKILL');

                const next = await client.call('exec.run', { command: 'echo after' });
                expect(asRecord(next.result).output).toContain('after');
                client.close();
            });
        });
    }, 12_000);

    test('keeps finished output for open and restart, and evicts finished rows at the cap', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await connect(agent.port, token);
                const spawned = await client.call('exec.spawn', { command: "printf 'kept\\n'" });
                const processId = asRecord(spawned.result).processId;
                await waitFor(async () => {
                    const opened = await client.call('exec.open', { processId });
                    return String(asRecord(opened.result).output).includes('kept');
                }, 'finished output');
                const restarted = await client.call('exec.restart', { processId });
                expect(restarted.result).toEqual({ ok: true });
                await client.call('exec.kill', { processId });

                for (let index = 0; index < 32; index += 1) {
                    const extra = await client.call('exec.spawn', { command: 'true' });
                    expect(extra.error).toBeUndefined();
                }
                await waitFor(async () => {
                    const extra = await client.call('exec.spawn', { command: 'true' });
                    return extra.error === undefined;
                }, 'a free process slot');
                client.close();
            });
        });
    });

    test('a stalled subscriber does not buffer the command or stall the agent', async () => {
        const before = process.memoryUsage().rss;
        let release: () => void = () => undefined;
        let held = false;
        const handle = spawnShell({
            command: 'head -c 8000000 /dev/zero',
            cwd: '/tmp',
            env: process.env,
            cap: 512 * 1024,
            onData: async () => {
                if (held) return;
                held = true;
                await new Promise<void>((resolve) => {
                    release = resolve;
                });
            },
        });
        await new Promise((resolve) => {
            setTimeout(resolve, 300);
        });
        const growth = process.memoryUsage().rss - before;
        const started = Date.now();
        await new Promise((resolve) => {
            setTimeout(resolve, 0);
        });
        expect(Date.now() - started).toBeLessThan(200);
        expect(growth).toBeLessThan(8 * 1024 * 1024);
        release();
        const code = await handle.exited;
        expect(code).toBe(0);
    });

    test('drops finished background processes so the table does not fill', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await connect(agent.port, token);
                for (let index = 0; index < 32; index += 1) {
                    const spawned = await client.call('exec.spawn', { command: 'true' });
                    expect(spawned.error).toBeUndefined();
                }
                await waitFor(async () => {
                    const extra = await client.call('exec.spawn', { command: 'true' });
                    return extra.error === undefined;
                }, 'a free process slot');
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

function restoreSecret(previous: string | undefined): void {
    if (previous === undefined) delete process.env.SANDBOX_SESSION_SECRET;
    else process.env.SANDBOX_SESSION_SECRET = previous;
}

function asRecord(value: unknown): Record<string, unknown> {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return {};
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
    const start = Date.now();
    for (;;) {
        if (await check()) return;
        if (Date.now() - start > 4000) throw new Error(`timed out waiting for ${label}`);
        await new Promise((resolve) => {
            setTimeout(resolve, 30);
        });
    }
}
