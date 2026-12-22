/**
 * Runs the file agent inside hive-sandbox-base with the demo site mounted
 * and drives it from a small WebSocket client. Skips when docker is missing.
 *
 * Host port 13511 is published to the container gateway port. It is not
 * 3100, 8083, or 55320–55329.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { signSessionToken } from '../src/session';

const HOST_PORT = 13511;
const CONTAINER_PORT = 13500;
const IMAGE = 'hive-sandbox-base';
const NAME = 'hive-sandbox-agent-smoke';
const SANDBOX_ID = 'sbx01234567';
const SECRET = 'smoke-secret-value';
const PREVIEW_HOST = `${SANDBOX_ID}.sbx.localhost`;

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

const docker = await commandOk('docker', ['info']);
if (!docker) {
    console.log('docker is not available; skipping the hive-sandbox agent smoke');
    process.exit(0);
}

const demoCopy = await mkdtemp(path.join(tmpdir(), 'hive-demo-'));
let started = false;
try {
    await cp(path.join(repoRoot, 'templates/demo-next'), demoCopy, { recursive: true });
    // The settings of the project must not get into the agent.
    await writeFile(path.join(demoCopy, '.env'), 'SMOKE_FROM_PROJECT=yes\n');
    await run('bun', ['run', 'bundle'], {
        cwd: path.join(repoRoot, 'packages/hive-sandbox-agent'),
    });
    await run('docker', ['build', '-t', IMAGE, path.join(repoRoot, 'docker/hive-sandbox')]);
    await run('docker', ['rm', '-f', NAME], { allowFailure: true });
    await run('docker', [
        'run',
        '-d',
        '--name',
        NAME,
        '--cpus=1',
        '--memory=2g',
        '--memory-swap=2g',
        '--security-opt',
        'no-new-privileges:true',
        '-p',
        `127.0.0.1:${String(HOST_PORT)}:${String(CONTAINER_PORT)}`,
        '-e',
        `SANDBOX_ID=${SANDBOX_ID}`,
        '-e',
        `SANDBOX_SESSION_SECRET=${SECRET}`,
        '-e',
        'SANDBOX_GATEWAY_PORT=13500',
        '-e',
        'SANDBOX_WATCH_POLLING=true',
        '-e',
        'SANDBOX_WATCH_POLL_MS=200',
        '-e',
        `SANDBOX_PREVIEW_HOST=${PREVIEW_HOST}`,
        '-e',
        'SANDBOX_MANAGER_INTERNAL_URL=',
        '--mount',
        `type=bind,src=${demoCopy},dst=/workspace`,
        IMAGE,
    ]);
    started = true;
    await waitForPort();

    const token = signSessionToken(SECRET, {
        v: 1,
        sid: SANDBOX_ID,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const base = `ws://127.0.0.1:${String(HOST_PORT)}/_agent`;
    const rejected = await closeCode(base);
    if (rejected !== 4401)
        throw new Error(`expected close 4401 without a token, got ${String(rejected)}`);

    const ws = connect(`${base}?token=${encodeURIComponent(token)}`);
    await opened(ws);
    const environment = await rpc(ws, 'exec.run', {
        command: `{
            cat /proc/[0-9]*/environ | tr '\\0' '\\n' | grep '^SANDBOX_SESSION_SECRET='
            env | grep '^SMOKE_FROM_PROJECT='
        } 2>/dev/null | wc -l`,
    });
    if (String(asRecord(environment.result).output).trim() !== '0') {
        throw new Error(
            `a process shows the secret, or the agent read .env: ${JSON.stringify(environment)}`,
        );
    }
    const read = await rpc(ws, 'fs.read', { path: 'app/page.tsx' });
    const page = asRecord(read.result);
    if (
        page.type !== 'text' ||
        typeof page.content !== 'string' ||
        !page.content.includes('Предметы')
    ) {
        throw new Error('demo page was not read from /workspace');
    }
    const wrote = await rpc(ws, 'fs.write', {
        path: 'smoke-agent.txt',
        type: 'text',
        content: 'from the agent\n',
    });
    if (!asRecord(wrote.result).ok) throw new Error('write failed');
    const watched = await rpc(ws, 'fs.watch', {
        path: './',
        recursive: true,
        excludes: ['node_modules'],
    });
    const watchId = asRecord(watched.result).watchId;
    if (typeof watchId !== 'string') throw new Error('watch did not return an id');
    const events = collectEvents(ws);
    await rpc(ws, 'fs.write', {
        path: 'smoke-watch.txt',
        type: 'text',
        content: 'watch me\n',
    });
    await waitForEvent(events, 'add', 'smoke-watch.txt');
    const escaped = await rpc(ws, 'fs.read', { path: '../etc/passwd' });
    const error = asRecord(escaped.error);
    if (error.code !== -32004)
        throw new Error(`expected forbidden_path, got ${JSON.stringify(escaped)}`);
    const archived = await rpc(ws, 'fs.archive', { path: '.' });
    const chunks = archived.notes.filter((note) => note.method === 'fs.archive.chunk');
    const gzip = Buffer.concat(
        chunks.map((note) => Buffer.from(String(note.params.data), 'base64')),
    );
    const result = asRecord(archived.result);
    if (createHash('sha256').update(gzip).digest('hex') !== result.sha256) {
        throw new Error('archive sha256 did not match');
    }
    await waitForPreview();
    await checkHmr(ws, String(page.content));
    ws.close();
    console.log(`hive-sandbox agent smoke passed (${NAME}, port ${String(HOST_PORT)})`);
} finally {
    if (started) await run('docker', ['rm', '-f', NAME], { allowFailure: true });
    await rm(demoCopy, { recursive: true, force: true });
}

function asRecord(value: unknown): Record<string, unknown> {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return {};
}

interface Note {
    method: string;
    params: Record<string, unknown>;
}

function collectEvents(ws: WebSocket): Note[] {
    const events: Note[] = [];
    ws.addEventListener('message', (event) => {
        const message = asRecord(JSON.parse(String(event.data)) as unknown);
        if (message.method !== 'fs.watch.event') return;
        events.push({ method: 'fs.watch.event', params: asRecord(message.params) });
    });
    return events;
}

async function waitForEvent(events: Note[], type: string, filePath: string): Promise<void> {
    const start = Date.now();
    for (;;) {
        const found = events.some((event) => {
            const paths = event.params.paths;
            return (
                event.params.type === type &&
                Array.isArray(paths) &&
                paths.some((item) => item === filePath)
            );
        });
        if (found) return;
        if (Date.now() - start > 3000) throw new Error(`no ${type} event for ${filePath}`);
        await new Promise((resolve) => {
            setTimeout(resolve, 30);
        });
    }
}

function rpc(
    ws: WebSocket,
    method: string,
    params: unknown,
): Promise<{ result?: unknown; error?: unknown; notes: Note[] }> {
    const id = `${method}-${String(Date.now())}-${String(Math.random())}`;
    const notes: Note[] = [];
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            ws.removeEventListener('message', onMessage);
            reject(new Error(`timed out waiting for ${method}`));
        }, 10000);
        const onMessage = (event: MessageEvent) => {
            const message = asRecord(JSON.parse(String(event.data)) as unknown);
            if (typeof message.method === 'string' && message.id === undefined) {
                const noteParams = asRecord(message.params);
                if (noteParams.id === id) {
                    notes.push({ method: message.method, params: noteParams });
                }
                return;
            }
            if (message.id !== id) return;
            clearTimeout(timer);
            ws.removeEventListener('message', onMessage);
            resolve({ result: message.result, error: message.error, notes });
        };
        ws.addEventListener('message', onMessage);
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
}

function opened(ws: WebSocket): Promise<void> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error('socket did not open'));
        }, 5000);
        ws.addEventListener('open', () => {
            clearTimeout(timer);
            resolve();
        });
        ws.addEventListener('close', (event) => {
            clearTimeout(timer);
            reject(new Error(`socket closed ${String(event.code)}`));
        });
    });
}

/** The gateway answers only for its own host name, and not every system resolves that. */
function connect(url: string): WebSocket {
    const Socket = WebSocket as unknown as new (
        target: string,
        socketOptions?: Bun.WebSocketOptions,
    ) => WebSocket;
    return new Socket(url, { headers: { Host: PREVIEW_HOST } });
}

function closeCode(url: string): Promise<number> {
    const ws = connect(url);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error('timed out waiting for close'));
        }, 5000);
        ws.addEventListener('close', (event) => {
            clearTimeout(timer);
            resolve(event.code);
        });
    });
}

async function waitForPreview(): Promise<void> {
    const start = Date.now();
    let last = '';
    for (;;) {
        try {
            const response = await fetch(`http://127.0.0.1:${String(HOST_PORT)}/`, {
                headers: { host: PREVIEW_HOST },
            });
            const text = await response.text();
            last = `${String(response.status)} ${text.slice(0, 120)}`;
            if (response.ok && text.includes('Предметы для тихих комнат')) return;
        } catch (error) {
            last = error instanceof Error ? error.message : 'fetch failed';
        }
        if (Date.now() - start > 8 * 60 * 1000) {
            const logs = await run('docker', ['logs', NAME], { capture: true, allowFailure: true });
            throw new Error(`preview was not ready (${last})\n${logs}`);
        }
        await new Promise((resolve) => {
            setTimeout(resolve, 2000);
        });
    }
}

async function checkHmr(agent: WebSocket, pageSource: string): Promise<void> {
    const socket = connect(`ws://127.0.0.1:${String(HOST_PORT)}/_next/webpack-hmr`);
    const opened = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error('HMR websocket did not open'));
        }, 10000);
        socket.addEventListener('open', () => {
            clearTimeout(timer);
            resolve();
        });
        socket.addEventListener('error', () => {
            clearTimeout(timer);
            reject(new Error('HMR websocket failed'));
        });
    });
    await opened;
    let frames = 0;
    socket.addEventListener('message', () => {
        frames += 1;
    });
    await new Promise((resolve) => {
        setTimeout(resolve, 500);
    });
    const baseline = frames;
    const message = new Promise<void>((resolve, reject) => {
        const handles: {
            poll?: ReturnType<typeof setInterval>;
            timer?: ReturnType<typeof setTimeout>;
        } = {};
        handles.poll = setInterval(() => {
            if (frames <= baseline) return;
            if (handles.poll !== undefined) clearInterval(handles.poll);
            if (handles.timer !== undefined) clearTimeout(handles.timer);
            resolve();
        }, 50);
        handles.timer = setTimeout(() => {
            if (handles.poll !== undefined) clearInterval(handles.poll);
            reject(new Error('HMR websocket stayed silent after a file edit'));
        }, 20000);
    });
    agent.send(
        JSON.stringify({
            jsonrpc: '2.0',
            id: 'hmr-write',
            method: 'fs.write',
            params: {
                path: 'app/page.tsx',
                type: 'text',
                content: `${pageSource}\n// hmr smoke ${String(Date.now())}\n`,
            },
        }),
    );
    await message;
    socket.close();
}

async function waitForPort(): Promise<void> {
    const start = Date.now();
    for (;;) {
        const logs = await run('docker', ['logs', NAME], { capture: true, allowFailure: true });
        if (logs.includes('listening on')) return;
        if (Date.now() - start > 15000) {
            throw new Error(`agent did not listen:\n${logs}`);
        }
        await new Promise((resolve) => {
            setTimeout(resolve, 200);
        });
    }
}

async function commandOk(cmd: string, args: string[]): Promise<boolean> {
    try {
        await run(cmd, args);
        return true;
    } catch {
        return false;
    }
}

function run(
    cmd: string,
    args: string[],
    options: { cwd?: string; allowFailure?: boolean; capture?: boolean } = {},
): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = spawn(cmd, args, { cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
        const chunks: Buffer[] = [];
        child.stdout.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            if (!options.capture) process.stdout.write(chunk);
        });
        child.stderr.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            if (!options.capture) process.stderr.write(chunk);
        });
        child.on('error', reject);
        child.on('close', (code) => {
            const text = Buffer.concat(chunks).toString('utf8');
            if ((code ?? 1) !== 0 && !options.allowFailure) {
                reject(new Error(`${cmd} ${args.join(' ')} exited ${String(code)}`));
                return;
            }
            resolve(text);
        });
    });
}
