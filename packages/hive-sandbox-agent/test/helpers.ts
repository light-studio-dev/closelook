import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { SessionTokenPayload } from '@onlook/hive-sandbox-contract';

import type { AgentConfigInput } from '../src/config';
import type { RunningAgent } from '../src/server';
import { startAgent } from '../src/server';
import { signSessionToken } from '../src/session';

export const SECRET = 'test-secret';
export const SANDBOX_ID = 'sbx01234567';

export function sessionToken(
    overrides: Partial<SessionTokenPayload> = {},
    secret = SECRET,
): string {
    const now = Math.floor(Date.now() / 1000);
    return signSessionToken(secret, {
        v: 1,
        sid: SANDBOX_ID,
        iat: now,
        exp: now + 3600,
        ...overrides,
    });
}

export async function withWorkspace<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(path.join(tmpdir(), 'hive-agent-'));
    try {
        return await fn(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

export async function withAgent(
    dir: string,
    fn: (agent: RunningAgent, token: string) => Promise<void>,
    overrides: Partial<AgentConfigInput> = {},
): Promise<void> {
    const agent = await startAgent({
        config: {
            sandboxId: SANDBOX_ID,
            sessionSecret: SECRET,
            listenHost: '127.0.0.1',
            port: 0,
            managerInternalUrl: null,
            watchPolling: true,
            watchPollMs: 50,
            watchNative: false,
            startDevTask: false,
            ...overrides,
            workspaceDir: dir,
        },
    });
    try {
        await fn(agent, sessionToken());
    } finally {
        await agent.stop();
    }
}
