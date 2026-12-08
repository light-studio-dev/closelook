import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { describe, expect, test } from 'bun:test';

import { ACTIVITY_SIGNATURE_HEADER } from '@onlook/hive-sandbox-contract';

import { ActivityReporter, activitySignature } from '../src/activity';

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
