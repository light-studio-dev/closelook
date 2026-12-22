import { describe, expect, test } from 'bun:test';

import { activitySignature } from '@onlook/hive-sandbox-agent/activity';

import type { Bench } from './helpers';
import { startServer } from '../src/server';
import { SERVICE_KEY, withManager } from './helpers';

type Call = (
    method: string,
    path: string,
    options?: { body?: unknown; headers?: Record<string, string> },
) => Promise<{ status: number; body: unknown }>;

const KEY = { authorization: `Bearer ${SERVICE_KEY}` };

async function withServer(fn: (call: Call, bench: Bench) => Promise<void>): Promise<void> {
    await withManager(async (bench) => {
        const server = startServer(bench.manager, { ...bench.config, port: 0 }, '127.0.0.1');
        const call: Call = async (method, path, options = {}) => {
            const body = options.body;
            const response = await fetch(new URL(path, server.url), {
                method,
                headers: options.headers ?? KEY,
                ...(body === undefined
                    ? {}
                    : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
            });
            return { status: response.status, body: await response.json() };
        };
        try {
            await fn(call, bench);
        } finally {
            await server.stop(true);
        }
    });
}

const reason = (answer: { status: number; body: unknown }) => {
    const { error } = answer.body as { error: { code: string; reason?: string } };
    return [answer.status, error.code, error.reason];
};

describe('manager REST', () => {
    test('needs the service key for everything but health', async () => {
        await withServer(async (call) => {
            expect(await call('GET', '/v1/health', { headers: {} })).toEqual({
                status: 200,
                body: { ok: true, protocolVersion: 1 },
            });
            const missing = [401, 'unauthorized', 'missing_credentials'];
            const wrong = [401, 'unauthorized', 'invalid_credentials'];
            for (const [method, path] of [
                ['GET', '/v1/sandboxes'],
                ['POST', '/v1/sandboxes'],
                ['GET', '/v1/sandboxes/sbx01234567'],
                ['DELETE', '/v1/sandboxes/sbx01234567'],
                ['POST', '/v1/sandboxes/sbx01234567/start'],
                ['GET', '/v1/nothing-here'],
                ['GET', `/v1/sandboxes?key=${SERVICE_KEY}`],
            ] as const) {
                expect(reason(await call(method, path, { headers: {} }))).toEqual(missing);
                expect(
                    reason(await call(method, path, { headers: { authorization: 'Bearer nope' } })),
                ).toEqual(wrong);
            }
        });
    });

    test('creates, lists, starts, sleeps and deletes', async () => {
        await withServer(async (call) => {
            const created = await call('POST', '/v1/sandboxes', { body: { title: 'Demo' } });
            expect(created.status).toBe(201);
            const { id } = created.body as { id: string };
            const list = await call('GET', '/v1/sandboxes');
            expect(list).toMatchObject({ status: 200, body: { sandboxes: [{ id }] } });
            expect(
                await call('POST', `/v1/sandboxes/${id}/start`, { body: { sessionLabel: 'me' } }),
            ).toMatchObject({ status: 200, body: { session: { sessionLabel: 'me' } } });
            // Both bodies are optional.
            expect((await call('POST', `/v1/sandboxes/${id}/start`)).status).toBe(200);
            expect(await call('POST', `/v1/sandboxes/${id}/sleep`)).toEqual({
                status: 200,
                body: { id, status: 'sleeping' },
            });
            expect(await call('GET', `/v1/sandboxes/${id}`)).toMatchObject({
                status: 200,
                body: { status: 'sleeping' },
            });
            expect((await call('DELETE', `/v1/sandboxes/${id}`)).status).toBe(200);
            expect(reason(await call('GET', `/v1/sandboxes/${id}`))).toEqual([
                404,
                'not_found',
                'sandbox_not_found',
            ]);
        });
    });

    test('refuses bad ids, bad bodies, unknown paths and what the MVP leaves out', async () => {
        await withServer(async (call) => {
            const badId = [400, 'bad_request', 'invalid_id'];
            expect(reason(await call('GET', '/v1/sandboxes/manager'))).toEqual(badId);
            expect(reason(await call('POST', '/v1/sandboxes/SBX01234567/start'))).toEqual(badId);
            const badBody = [400, 'bad_request', 'invalid_body'];
            for (const body of ['{', '[]', '"x"', { title: 5 }, { tags: 'demo' }, { tags: [1] }]) {
                expect(reason(await call('POST', '/v1/sandboxes', { body }))).toEqual(badBody);
            }
            expect(reason(await call('GET', '/v1/other'))).toEqual([404, 'not_found', undefined]);
            const later = [501, 'not_implemented', 'not_implemented'];
            expect(reason(await call('POST', '/v1/sandboxes/from-git', { body: {} }))).toEqual(
                later,
            );
            expect(reason(await call('POST', '/v1/sandboxes/sbx01234567/fork'))).toEqual(later);
        });
    });
});

describe('activity reports', () => {
    test('are accepted with the signature of the sandbox or with the service key', async () => {
        await withServer(async (call, { docker }) => {
            const created = await call('POST', '/v1/sandboxes');
            const { id } = created.body as { id: string };
            const secret = docker.env(`hive-sandbox-${id}`).get('SANDBOX_SESSION_SECRET') ?? '';
            const report = (options: {
                at?: string;
                count?: number;
                signature?: string;
                headers?: Record<string, string>;
            }) => {
                const at = options.at ?? new Date().toISOString();
                const signature =
                    options.signature ?? activitySignature(secret, id, at, options.count ?? 1);
                return call('POST', `/v1/sandboxes/${id}/activity`, {
                    body: { at, activeConnections: options.count ?? 1 },
                    headers: options.headers ?? { 'x-hive-sandbox-signature': signature },
                });
            };
            const at = new Date().toISOString();
            expect(await report({ at, count: 2 })).toEqual({
                status: 200,
                body: { id, lastActivityAt: at, lastActiveConnections: 2, status: 'running' },
            });
            expect((await report({ headers: KEY })).status).toBe(200);

            const refused = (answer: { status: number; body: unknown }) => reason(answer)[2];
            expect(refused(await report({ signature: 'ab'.repeat(32) }))).toBe(
                'activity_signature',
            );
            expect(refused(await report({ headers: {} }))).toBe('missing_credentials');
            const old = new Date(Date.now() - 60_000).toISOString();
            expect(refused(await report({ at: old }))).toBe('activity_skew');
            // A wrong key is not saved by a right signature.
            const now = new Date().toISOString();
            expect(
                refused(
                    await report({
                        at: now,
                        headers: {
                            authorization: 'Bearer nope',
                            'x-hive-sandbox-signature': activitySignature(secret, id, now, 1),
                        },
                    }),
                ),
            ).toBe('invalid_credentials');
            expect(refused(await report({ count: -1 }))).toBe('invalid_body');
            expect(refused(await report({ at: 'yesterday' }))).toBe('invalid_body');
        });
    });
});
