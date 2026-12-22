import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';

import { ACTIVITY_SIGNATURE_HEADER } from '@onlook/hive-sandbox-contract';

import { ActivityReporter, activitySignature } from '../src/activity';
import { sessionToken, withAgent, withWorkspace } from './helpers';

describe('activity reports', () => {
    test('a state request with the token is answered and does not count as a connection', async () => {
        const reports: unknown[] = [];
        const manager = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(req) {
                reports.push(
                    ((await req.json()) as { activeConnections: unknown }).activeConnections,
                );
                return Response.json({});
            },
        });
        try {
            await withWorkspace(async (dir) => {
                await withAgent(
                    dir,
                    async (agent, token) => {
                        const ask = (value: string) =>
                            fetch(`http://127.0.0.1:${String(agent.port)}/_agent`, {
                                headers: { authorization: `Bearer ${value}` },
                            });
                        const answer = await ask(token);
                        expect(answer.status).toBe(200);
                        expect(await answer.json()).toEqual({
                            dev: { taskId: 'dev', state: 'idle', port: 3999 },
                        });
                        expect((await ask(sessionToken({}, 'other-secret'))).status).toBe(426);
                        await Bun.sleep(100);
                        expect(reports).toEqual([0]);
                    },
                    { managerInternalUrl: manager.url.origin, devPort: 3999 },
                );
            });
        } finally {
            await manager.stop(true);
        }
    });

    test('repeats the report of no connections until the manager accepts it', async () => {
        const seen: number[] = [];
        let refuse = 2;
        const reporter = reportTo((count) => {
            seen.push(count);
            refuse -= 1;
            return refuse >= 0 ? 503 : 200;
        });
        reporter.note(0);
        await waitFor(() => seen.length >= 3);
        await pause(100);
        // Accepted the third time. More of them would keep the sandbox awake.
        expect(seen).toEqual([0, 0, 0]);
        reporter.stop();
    });

    test('stops repeating it as soon as someone connects', async () => {
        const seen: number[] = [];
        const reporter = reportTo((count) => {
            seen.push(count);
            return 503;
        });
        reporter.note(0);
        await waitFor(() => seen.length >= 2);
        reporter.note(1);
        await waitFor(() => seen.includes(1));
        await pause(100);
        expect(seen.slice(seen.indexOf(1))).toEqual([1]);
        reporter.stop();
    });

    test('a report that got through ends the repeating of an older one', async () => {
        const seen: number[] = [];
        const reporter = reportTo((count) => {
            seen.push(count);
            return seen.length === 1 ? 503 : 200;
        });
        reporter.note(0);
        reporter.note(1);
        reporter.note(0);
        await waitFor(() => seen.length >= 3);
        await pause(100);
        expect(seen).toEqual([0, 1, 0]);
        reporter.stop();
    });

    test('sends the reports in order, even when one takes long', async () => {
        const seen: number[] = [];
        const reporter = reportTo(async (count) => {
            if (count === 1) await pause(80);
            seen.push(count);
            return 200;
        });
        reporter.note(1);
        reporter.note(0);
        await waitFor(() => seen.length >= 2);
        expect(seen).toEqual([1, 0]);
        reporter.stop();
    });
});

/** A reporter that repeats after 20 ms and asks `answer` for the status of each report. */
function reportTo(answer: (count: number) => number | Promise<number>): ActivityReporter {
    const fetchImpl = async (_url: unknown, init?: RequestInit): Promise<Response> => {
        const body = JSON.parse(init?.body as string) as { activeConnections: number };
        return new Response('{}', { status: await answer(body.activeConnections) });
    };
    return new ActivityReporter({
        sandboxId: 'sbx01234567',
        secret: 'test-secret',
        managerInternalUrl: 'http://manager.invalid',
        intervalSeconds: 3600,
        retryMs: 20,
        fetchImpl: fetchImpl as typeof fetch,
    });
}

function pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

describe('activity signature', () => {
    test('is lowercase hex HMAC over id, time, and count separated by newlines', () => {
        const sandboxId = 'sbx01234567';
        const at = '2026-12-08T20:15:00.000Z';
        const expected = createHmac('sha256', 'test-secret')
            .update(`${sandboxId}\n${at}\n1`)
            .digest('hex');
        expect(activitySignature('test-secret', sandboxId, at, 1)).toBe(expected);
        expect(activitySignature('test-secret', sandboxId, at, 1)).toMatch(/^[0-9a-f]+$/);
    });

    test('posts the signed body when the connection count changes', async () => {
        const bodies: {
            signature: string | undefined;
            json: { at: string; activeConnections: number };
        }[] = [];
        const server = createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (chunk: Buffer) => {
                chunks.push(chunk);
            });
            req.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                const header = req.headers[ACTIVITY_SIGNATURE_HEADER.toLowerCase()];
                bodies.push({
                    signature: Array.isArray(header) ? header[0] : header,
                    json: JSON.parse(raw) as { at: string; activeConnections: number },
                });
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end('{}');
            });
        });
        await new Promise<void>((resolve) => {
            server.listen(0, '127.0.0.1', () => {
                resolve();
            });
        });
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('no port');
        const reporter = new ActivityReporter({
            sandboxId: 'sbx01234567',
            secret: 'test-secret',
            managerInternalUrl: `http://127.0.0.1:${String(address.port)}`,
            intervalSeconds: 3600,
            now: () => new Date('2026-12-08T20:15:00.000Z'),
        });
        try {
            reporter.note(0);
            reporter.note(1);
            await waitFor(() => bodies.length >= 2);
            const zero = bodies[0];
            const one = bodies[1];
            if (zero === undefined || one === undefined) throw new Error('missing reports');
            expect(zero.json).toEqual({ at: '2026-12-08T20:15:00.000Z', activeConnections: 0 });
            expect(one.json.activeConnections).toBe(1);
            expect(zero.signature).toBe(
                activitySignature('test-secret', 'sbx01234567', zero.json.at, 0),
            );
            expect(one.signature).toBe(
                activitySignature('test-secret', 'sbx01234567', one.json.at, 1),
            );
        } finally {
            reporter.stop();
            await new Promise<void>((resolve, reject) => {
                server.close((error) => {
                    if (error) reject(error);
                    else resolve();
                });
            });
        }
    });
});

async function waitFor(ready: () => boolean): Promise<void> {
    const start = Date.now();
    while (!ready()) {
        if (Date.now() - start > 2000) throw new Error('timed out waiting for activity');
        await new Promise((resolve) => {
            setTimeout(resolve, 20);
        });
    }
}
