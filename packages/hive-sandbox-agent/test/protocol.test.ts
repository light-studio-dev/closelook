import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { connect as connectTcp } from 'node:net';
import path from 'node:path';

import { AGENT_ERROR_CODE, WS_CLOSE_CODE } from '@onlook/hive-sandbox-contract';

import { signSessionToken } from '../src/session';
import { AgentClient, closeCode, expectError } from './client';
import { SANDBOX_ID, SECRET, sessionToken, withAgent, withWorkspace } from './helpers';

describe('agent protocol', () => {
    test('closes when the token is missing, wrong, for another sandbox, or the version mismatches', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent) => {
                const base = `ws://127.0.0.1:${String(agent.port)}/_agent`;
                expect(await closeCode(base)).toBe(WS_CLOSE_CODE.unauthorized);
                expect(await closeCode(`${base}?token=nope`)).toBe(WS_CLOSE_CODE.unauthorized);
                const other = signSessionToken(SECRET, {
                    v: 1,
                    sid: 'sbx89abcdef',
                    iat: Math.floor(Date.now() / 1000),
                    exp: Math.floor(Date.now() / 1000) + 3600,
                });
                expect(await closeCode(`${base}?token=${other}`)).toBe(
                    WS_CLOSE_CODE.sandboxMismatch,
                );
                expect(await closeCode(`${base}?v=2&token=${sessionToken()}`)).toBe(
                    WS_CLOSE_CODE.unsupportedVersion,
                );
                const client = await AgentClient.connect(`${base}?token=${sessionToken()}`);
                const pong = await client.call('ping', {});
                expect(pong.result).toEqual({ pong: true });
                client.close();
            });
        });
    });

    test('rejects paths that leave the workspace', async () => {
        await withWorkspace(async (dir) => {
            const outside = path.join(path.dirname(dir), `hive-outside-${path.basename(dir)}.txt`);
            await writeFile(outside, 'secret');
            try {
                await withAgent(dir, async (agent, token) => {
                    const client = await AgentClient.connect(agentUrl(agent.port, token));
                    const escaped = await client.call('fs.read', {
                        path: `../${path.basename(outside)}`,
                    });
                    expectError(escaped, AGENT_ERROR_CODE.forbiddenPath, 'forbidden_path');

                    const prefixed = await client.call('fs.read', {
                        path: `${dir}/../../etc/passwd`,
                    });
                    expectError(prefixed, AGENT_ERROR_CODE.forbiddenPath, 'forbidden_path');

                    await symlink('/etc/passwd', path.join(dir, 'escape'));
                    const link = await client.call('fs.read', { path: 'escape' });
                    expectError(link, AGENT_ERROR_CODE.forbiddenPath, 'forbidden_path');

                    const nul = await client.call('fs.read', { path: 'bad\0name' });
                    expectError(nul, AGENT_ERROR_CODE.invalidParams, 'invalid_params');
                    client.close();
                });
            } finally {
                await rm(outside, { force: true });
            }
        });
    });

    test('reads, writes, lists, stats, renames, copies, removes, and makes directories', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await AgentClient.connect(agentUrl(agent.port, token));

                const missingParent = await client.call('fs.write', {
                    path: 'missing/a.txt',
                    type: 'text',
                    content: 'nope',
                });
                expectError(missingParent, AGENT_ERROR_CODE.notFound, 'not_found');

                expect((await client.call('fs.mkdir', { path: 'src/app' })).result).toEqual({
                    ok: true,
                });
                expect((await client.call('fs.mkdir', { path: 'src/app' })).result).toEqual({
                    ok: true,
                });

                const wrote = await client.call('fs.write', {
                    path: 'src/app/page.tsx',
                    type: 'text',
                    content: 'export const x = 1\n',
                    overwrite: true,
                });
                expect(wrote.result).toEqual({ ok: true });

                const again = await client.call('fs.write', {
                    path: 'src/app/page.tsx',
                    type: 'text',
                    content: 'no',
                    overwrite: false,
                });
                expectError(again, AGENT_ERROR_CODE.alreadyExists, 'already_exists');

                const read = await client.call('fs.read', { path: '/src/app/page.tsx' });
                expect(read.result).toEqual({
                    path: 'src/app/page.tsx',
                    type: 'text',
                    content: 'export const x = 1\n',
                });
                const prefixed = await client.call('fs.read', {
                    path: `${dir.replaceAll('\\', '/')}/src/app/page.tsx`,
                });
                expect(asRecord(prefixed.result).path).toBe('src/app/page.tsx');

                const stat = asRecord(
                    (await client.call('fs.stat', { path: 'src/app/page.tsx' })).result,
                );
                expect(stat.type).toBe('file');
                expect(stat.isSymlink).toBe(false);
                expect(stat.size).toBe(Buffer.byteLength('export const x = 1\n'));

                await mkdir(path.join(dir, 'node_modules'));
                const listed = asRecord((await client.call('fs.list', { path: './' })).result);
                const names = (listed.files as { name: string }[]).map((entry) => entry.name);
                expect(names).toContain('src');
                expect(names).toContain('node_modules');
                expect(names).not.toContain('.');
                expect(names).not.toContain('..');

                expect(
                    (
                        await client.call('fs.rename', {
                            oldPath: 'src/app/page.tsx',
                            newPath: 'src/app/home.tsx',
                        })
                    ).result,
                ).toEqual({ ok: true });
                const renamedAway = await client.call('fs.read', { path: 'src/app/page.tsx' });
                expectError(renamedAway, AGENT_ERROR_CODE.notFound, 'not_found');

                const copyDir = await client.call('fs.copy', {
                    sourcePath: 'src',
                    targetPath: 'copy',
                });
                expectError(copyDir, AGENT_ERROR_CODE.conflict, 'conflict');
                expect(
                    (
                        await client.call('fs.copy', {
                            sourcePath: 'src',
                            targetPath: 'copy',
                            recursive: true,
                        })
                    ).result,
                ).toEqual({ ok: true });
                const copied = await client.call('fs.read', { path: 'copy/app/home.tsx' });
                expect(asRecord(copied.result).content).toBe('export const x = 1\n');

                const occupied = await client.call('fs.rename', {
                    oldPath: 'copy/app/home.tsx',
                    newPath: 'src/app/home.tsx',
                });
                expectError(occupied, AGENT_ERROR_CODE.alreadyExists, 'already_exists');

                const notEmpty = await client.call('fs.remove', { path: 'src' });
                expectError(notEmpty, AGENT_ERROR_CODE.conflict, 'conflict');
                expect((await client.call('fs.remove', { path: 'gone.txt' })).result).toEqual({
                    ok: true,
                });
                expect(
                    (await client.call('fs.remove', { path: 'copy', recursive: true })).result,
                ).toEqual({
                    ok: true,
                });

                const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]);
                expect(
                    (
                        await client.call('fs.write', {
                            path: 'public.png',
                            type: 'binary',
                            encoding: 'base64',
                            content: png.toString('base64'),
                        })
                    ).result,
                ).toEqual({ ok: true });
                const binary = asRecord(
                    (await client.call('fs.read', { path: 'public.png' })).result,
                );
                expect(binary.type).toBe('binary');
                expect(binary.encoding).toBe('base64');
                expect(Buffer.from(String(binary.content), 'base64').equals(png)).toBe(true);

                await writeFile(path.join(dir, 'icon.svg'), '<svg></svg>');
                const svg = asRecord((await client.call('fs.read', { path: 'icon.svg' })).result);
                expect(svg.type).toBe('text');
                expect(svg.content).toBe('<svg></svg>');

                await writeFile(path.join(dir, 'nul.txt'), Buffer.from([0x61, 0x00, 0x62]));
                const sniffed = asRecord(
                    (await client.call('fs.read', { path: 'nul.txt' })).result,
                );
                expect(sniffed.type).toBe('binary');

                const directory = await client.call('fs.read', { path: 'src' });
                expectError(directory, AGENT_ERROR_CODE.notAFile, 'not_a_file');
                const fileAsDir = await client.call('fs.list', { path: 'icon.svg' });
                expectError(fileAsDir, AGENT_ERROR_CODE.notADirectory, 'not_a_directory');

                client.close();
            });
        });
    });

    test('saves every file when many writes arrive at once', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await AgentClient.connect(
                    `ws://127.0.0.1:${String(agent.port)}/_agent?token=${token}`,
                );
                // The editor does this when it opens a project.
                const names = Array.from(
                    { length: 300 },
                    (_, index) => `page-${String(index)}.tsx`,
                );
                const replies = await Promise.all(
                    names.map((name) =>
                        client.call(
                            'fs.write',
                            { path: name, type: 'text', content: name },
                            20_000,
                        ),
                    ),
                );
                expect(replies.filter((reply) => reply.error !== undefined).length).toBe(0);
                expect((await readdir(dir)).sort()).toEqual([...names].sort());
                client.close();
            });
        });
    }, 30_000);

    test('two requests of the largest size can wait at once', async () => {
        const maxMessageBytes = 64 * 1024;
        const params = { path: 'a', type: 'text', content: '' };
        const frame = JSON.stringify({ jsonrpc: '2.0', id: '1', method: 'fs.write', params });
        const largest = { ...params, content: 'x'.repeat(maxMessageBytes - frame.length) };
        await withWorkspace(async (dir) => {
            await withAgent(
                dir,
                async (agent, token) => {
                    const client = await AgentClient.connect(
                        `ws://127.0.0.1:${String(agent.port)}/_agent?token=${token}`,
                    );
                    const replies = await Promise.all([
                        client.call('fs.write', largest),
                        client.call('fs.write', largest),
                    ]);
                    expect(replies.map((reply) => reply.result)).toEqual([
                        { ok: true },
                        { ok: true },
                    ]);
                    client.close();
                },
                { maxMessageBytes },
            );
        });
    });

    test('refuses a request only while too much data is waiting', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(
                dir,
                async (agent, token) => {
                    const client = await AgentClient.connect(
                        `ws://127.0.0.1:${String(agent.port)}/_agent?token=${token}`,
                    );
                    const write = (name: string) =>
                        client.call('fs.write', {
                            path: name,
                            type: 'text',
                            content: 'x'.repeat(40_000),
                        });
                    // Keeps the writes below waiting. Three of them fit into the
                    // room for two messages of the largest size, four do not.
                    const busy = client.call('exec.run', { command: 'sleep 0.5' });
                    const replies = await Promise.all(['a', 'b', 'c', 'd'].map(write));
                    await busy;
                    expect(replies.map((reply) => reply.error?.message)).toEqual([
                        undefined,
                        undefined,
                        undefined,
                        'Too many queued requests',
                    ]);
                    expect((await write('d')).result).toEqual({ ok: true });
                    client.close();
                },
                { maxMessageBytes: 64 * 1024 },
            );
        });
    });

    test('streams a tar.gz archive in base64 chunks', async () => {
        await withWorkspace(async (dir) => {
            await writeFile(path.join(dir, 'keep.txt'), 'hello');
            await mkdir(path.join(dir, 'node_modules'), { recursive: true });
            await writeFile(path.join(dir, 'node_modules', 'skip.js'), 'no');
            await withAgent(
                dir,
                async (agent, token) => {
                    const client = await AgentClient.connect(agentUrl(agent.port, token));
                    const reply = await client.call('fs.archive', { path: '.' });
                    const result = asRecord(reply.result);
                    expect(result.format).toBe('tar');
                    expect(result.encoding).toBe('gzip');
                    expect(reply.notes.map((note) => note.method)).toEqual(
                        Array.from({ length: reply.notes.length }, () => 'fs.archive.chunk'),
                    );
                    const indexes = reply.notes.map((note) => note.params.index);
                    expect(indexes).toEqual([...indexes].sort((a, b) => Number(a) - Number(b)));
                    const glued = Buffer.concat(
                        reply.notes.map((note) => Buffer.from(String(note.params.data), 'base64')),
                    );
                    if (
                        typeof result.byteLength !== 'number' ||
                        typeof result.chunkCount !== 'number' ||
                        typeof result.sha256 !== 'string'
                    ) {
                        throw new Error(
                            'archive result is missing byteLength, chunkCount, or sha256',
                        );
                    }
                    expect(glued.length).toBe(result.byteLength);
                    expect(reply.notes.length).toBe(result.chunkCount);
                    const { createHash } = await import('node:crypto');
                    const { gunzipSync } = await import('node:zlib');
                    expect(createHash('sha256').update(glued).digest('hex')).toBe(result.sha256);
                    const text = gunzipSync(glued).toString('utf8');
                    expect(text).toContain('keep.txt');
                    expect(text).not.toContain('skip.js');
                    client.close();
                },
                { archiveChunkBytes: 32 },
            );
        });
    });

    test('watch reports add, change, rename, and remove, and skips excludes', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await AgentClient.connect(agentUrl(agent.port, token));
                const watched = await client.call('fs.watch', {
                    path: './',
                    recursive: true,
                    excludes: ['node_modules'],
                });
                const watchId = asRecord(watched.result).watchId;
                expect(typeof watchId).toBe('string');

                const started = Date.now();
                await writeFile(path.join(dir, 'a.txt'), 'one');
                await waitEvent(client, 'add', 'a.txt');
                expect(Date.now() - started).toBeLessThan(50 * 2 + 500);

                await writeFile(path.join(dir, 'a.txt'), 'two-two');
                await waitEvent(client, 'change', 'a.txt');

                const { rename } = await import('node:fs/promises');
                await rename(path.join(dir, 'a.txt'), path.join(dir, 'b.txt'));
                await waitEvent(client, 'rename', 'a.txt');

                const { unlink } = await import('node:fs/promises');
                await unlink(path.join(dir, 'b.txt'));
                await waitEvent(client, 'remove', 'b.txt');

                await mkdir(path.join(dir, 'node_modules'), { recursive: true });
                const before = client.events.length;
                await writeFile(path.join(dir, 'node_modules', 'x.js'), 'skip');
                await writeFile(path.join(dir, 'keep.txt'), 'yes');
                await waitEvent(client, 'add', 'keep.txt');
                const fresh = client.events.slice(before);
                expect(
                    fresh.some((event) =>
                        pathsOf(event).some((filePath) => filePath.includes('node_modules')),
                    ),
                ).toBe(false);

                const unknown = await client.call('fs.unwatch', { watchId: 'w-missing' });
                expectError(unknown, AGENT_ERROR_CODE.notFound, 'not_found');
                expect((await client.call('fs.unwatch', { watchId })).result).toEqual({ ok: true });
                client.close();
            });
        });
    });

    test('rejects unknown methods and numeric ids', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(dir, async (agent, token) => {
                const client = await AgentClient.connect(agentUrl(agent.port, token));
                const missing = await client.call('fs.nope', {});
                expectError(missing, AGENT_ERROR_CODE.methodNotFound);

                const ran = await client.call('exec.run', { command: 'true' });
                expect(asRecord(ran.result).exitCode).toBe(0);
                const dev = await client.call('task.get', { id: 'dev' });
                expect(asRecord(dev.result).state).toBe('idle');
                const created = await client.call('pty.create', {});
                const ptyId = asRecord(created.result).id;
                expect(typeof ptyId).toBe('string');
                expect((await client.call('pty.kill', { id: ptyId })).result).toEqual({ ok: true });

                const bad = await rawCall(agent.port, token, {
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'ping',
                    params: {},
                });
                expect(asRecord(bad).error && asRecord(asRecord(bad).error).code).toBe(
                    AGENT_ERROR_CODE.invalidRequest,
                );

                const broken = await rawText(agent.port, token, '{');
                expect(asRecord(asRecord(broken).error).code).toBe(AGENT_ERROR_CODE.parseError);
                expect(asRecord(broken).id).toBeNull();
                client.close();
            });
        });
    });

    test('delivers an archive larger than 20 MB', async () => {
        await withWorkspace(async (dir) => {
            await writeFile(path.join(dir, 'big.bin'), randomBytes(20 * 1024 * 1024));
            await withAgent(dir, async (agent, token) => {
                const client = await AgentClient.connect(agentUrl(agent.port, token));
                const reply = await client.call('fs.archive', { path: 'big.bin' }, 20_000);
                const result = asRecord(reply.result);
                if (
                    typeof result.byteLength !== 'number' ||
                    typeof result.chunkCount !== 'number' ||
                    typeof result.sha256 !== 'string'
                ) {
                    throw new Error('archive result did not arrive');
                }
                expect(result.byteLength).toBeGreaterThan(14 * 1024 * 1024);
                expect(reply.notes.length).toBe(result.chunkCount);
                expect(reply.notes.length).toBeGreaterThan(56);
                const glued = Buffer.concat(
                    reply.notes.map((note) => Buffer.from(String(note.params.data), 'base64')),
                );
                expect(glued.length).toBe(result.byteLength);
                const { createHash } = await import('node:crypto');
                expect(createHash('sha256').update(glued).digest('hex')).toBe(result.sha256);
                client.close();
            });
        });
    }, 30_000);

    test('answers 421 when the preview host does not match', async () => {
        await withWorkspace(async (dir) => {
            await withAgent(
                dir,
                async (agent) => {
                    expect(await httpStatus(agent.port, 'evil.example', '/_agent')).toBe(421);
                    expect(
                        await httpStatus(agent.port, `${SANDBOX_ID}.sbx.localhost`, '/_agent'),
                    ).toBe(426);
                    expect(
                        await httpStatus(agent.port, `${SANDBOX_ID}.sbx.localhost`, '/index'),
                    ).toBe(502);
                },
                { previewHost: `${SANDBOX_ID}.sbx.localhost`, devPort: 13521 },
            );
        });
    });
});

function agentUrl(port: number, token: string): string {
    return `ws://127.0.0.1:${String(port)}/_agent?token=${encodeURIComponent(token)}`;
}

function asRecord(value: unknown): Record<string, unknown> {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return {};
}

async function waitEvent(client: AgentClient, type: string, filePath: string): Promise<void> {
    const start = Date.now();
    for (;;) {
        const found = client.events.find(
            (event) =>
                event.method === 'fs.watch.event' &&
                event.params.type === type &&
                pathsOf(event).includes(filePath),
        );
        if (found !== undefined) return;
        if (Date.now() - start > 800) {
            throw new Error(`no ${type} ${filePath}: ${JSON.stringify(client.events)}`);
        }
        await new Promise((resolve) => {
            setTimeout(resolve, 15);
        });
    }
}

function pathsOf(event: { params: Record<string, unknown> }): string[] {
    const paths = event.params.paths;
    return Array.isArray(paths)
        ? paths.filter((item): item is string => typeof item === 'string')
        : [];
}

function httpStatus(port: number, host: string, requestPath: string): Promise<number> {
    return readHttp(port, host, requestPath).then((response) => response.status);
}

/**
 * Bun 1.3.1 keeps the TCP connection open after an async preview response.
 * A complete Content-Length body is the response; don't wait for FIN.
 */
function readHttp(
    port: number,
    host: string,
    requestPath: string,
): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let settled = false;
        const socket = connectTcp(port, '127.0.0.1', () => {
            socket.write(
                `GET ${requestPath} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
            );
        });
        const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            const raw = Buffer.concat(chunks).toString('utf8');
            const split = raw.split('\r\n\r\n');
            const head = split[0] ?? '';
            resolve({
                status: Number(head.split(' ')[1]),
                body: split.slice(1).join('\r\n\r\n'),
            });
        };
        const timer = setTimeout(finish, 2000);
        socket.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            const raw = Buffer.concat(chunks);
            const marker = raw.indexOf('\r\n\r\n');
            if (marker === -1) return;
            const head = raw.subarray(0, marker).toString('utf8');
            const match = /content-length:\s*(\d+)/i.exec(head);
            if (match?.[1] !== undefined && raw.length >= marker + 4 + Number(match[1])) finish();
        });
        socket.on('end', finish);
        socket.on('error', (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
        });
    });
}

function rawCall(port: number, token: string, body: unknown): Promise<unknown> {
    return rawText(port, token, JSON.stringify(body));
}

function rawText(port: number, token: string, text: string): Promise<unknown> {
    const ws = new WebSocket(agentUrl(port, token));
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error('timed out'));
        }, 5000);
        ws.addEventListener('open', () => {
            ws.send(text);
        });
        ws.addEventListener('message', (event) => {
            clearTimeout(timer);
            resolve(JSON.parse(String(event.data)) as unknown);
            ws.close();
        });
        ws.addEventListener('error', () => {
            clearTimeout(timer);
            reject(new Error('socket error'));
        });
    });
}
