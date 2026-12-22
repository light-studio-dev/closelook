import { beforeEach, describe, expect, mock, test } from 'bun:test';

import { Templates } from '@onlook/models';

const calls: unknown[][] = [];
const session = { sandboxId: 'abc123' };

/** Stands in for the CodeSandbox SDK and remembers what it was asked. */
class FakeSdk {
    sandboxes = {
        create: (options: { source: string }) => {
            const { source, ...rest } = options;
            calls.push(['create', source, JSON.parse(JSON.stringify(rest))]);
            return Promise.resolve({ id: 'new123' });
        },
        resume: (id: string) => {
            calls.push(['resume', id]);
            return Promise.resolve({
                connect: () => {
                    calls.push(['connect']);
                    return Promise.resolve({ disconnect: () => Promise.resolve() });
                },
                createBrowserSession: (options: unknown) => {
                    calls.push(['session', options]);
                    return Promise.resolve(session);
                },
            });
        },
    };
}

void mock.module('@codesandbox/sdk', () => ({ CodeSandbox: FakeSdk }));
void mock.module('@codesandbox/sdk/browser', () => ({
    connectToSandbox: async (options: {
        session: unknown;
        getSession: (id: string) => Promise<unknown>;
    }) => {
        calls.push(['browser', options.session, await options.getSession('abc123')]);
        return {
            keepActiveWhileConnected: (value: boolean) => calls.push(['keepActive', value]),
        };
    },
}));

const { connectWithSession, createSandboxFactory } = await import('../src');

beforeEach(() => {
    calls.length = 0;
});

describe('CodeSandbox', () => {
    const sandboxes = createSandboxFactory('code_sandbox');

    test('is what the server uses when nothing is set', async () => {
        await createSandboxFactory(undefined).createProject({ source: 'template', id: 'x' });
        expect(calls).toEqual([['create', 'template', { id: 'x' }]]);
    });

    test('creates a sandbox from a template', async () => {
        const { id, port } = sandboxes.templates[Templates.EMPTY_NEXTJS];
        expect(port).toBe(3000);
        expect(
            await sandboxes.createProject({
                source: 'template',
                id,
                title: 'Demo',
                description: 'A demo',
                tags: ['a'],
            }),
        ).toEqual({ id: 'new123' });
        expect(calls).toEqual([
            ['create', 'template', { id, title: 'Demo', description: 'A demo', tags: ['a'] }],
        ]);
        expect(sandboxes.templates[Templates.BLANK].id).not.toBe(id);
    });

    test('creates a sandbox from a repository', async () => {
        const repository = { repoUrl: 'https://example.com/repo.git', branch: 'main' };
        expect(await sandboxes.createProjectFromGit(repository)).toEqual({ id: 'new123' });
        expect(calls).toEqual([
            ['create', 'git', { url: 'https://example.com/repo.git', branch: 'main' }],
        ]);
    });

    test('wakes a sandbox and issues a session for the browser', async () => {
        const provider = await sandboxes.connect({ sandboxId: 'abc123', userId: 'user' });
        expect(await provider.createSession({ args: { id: 'user' } })).toEqual(session);
        expect(calls).toEqual([
            ['resume', 'abc123'],
            ['session', { id: 'user' }],
        ]);
        calls.length = 0;
        await sandboxes.connect({ sandboxId: 'abc123', initClient: true });
        expect(calls).toEqual([['resume', 'abc123'], ['connect']]);
    });

    test('connects in the browser with sessions from the server', async () => {
        let asked = 0;
        const getSession = () => {
            asked += 1;
            return Promise.resolve({ ...session, asked });
        };
        await connectWithSession({ sandboxId: 'abc123', getSession });
        expect(calls).toEqual([
            ['browser', { ...session, asked: 1 }, { ...session, asked: 2 }],
            ['keepActive', true],
        ]);
        calls.length = 0;
        await connectWithSession({
            sandboxId: 'abc123',
            keepActiveWhileConnected: false,
            getSession,
        });
        expect(calls.at(-1)).toEqual(['keepActive', false]);
    });
});

describe('preview address', () => {
    test('of CodeSandbox has the sandbox and the port in the host name', () => {
        const sandboxes = createSandboxFactory('code_sandbox');
        const url = sandboxes.previewUrl('abc123', 8080);
        expect(url).toBe('https://abc123-8080.csb.app');
        expect(sandboxes.previewPort(url)).toBe(8080);
        // A frame can show any page of the site.
        expect(sandboxes.previewPort(`${url}/about?x=1#y`)).toBe(8080);
        for (const other of [
            'https://example.com',
            'https://abc123-8080.csb.app.example.com',
            'http://abc123-8080.csb.app',
            'https://abc123-port.csb.app',
            'not an address',
            '',
        ]) {
            expect(sandboxes.previewPort(other)).toBeNull();
        }
    });

    test('follows SANDBOX_PREVIEW_BASE_URL', () => {
        const sandboxes = createSandboxFactory('code_sandbox', {
            previewBaseUrl: 'https://{port}.{id}.preview.example/',
        });
        const url = sandboxes.previewUrl('abc123', 3000);
        expect(url).toBe('https://3000.abc123.preview.example');
        expect(sandboxes.previewPort(`${url}/a`)).toBe(3000);
        const withoutPort = createSandboxFactory('code_sandbox', {
            previewBaseUrl: 'https://{id}.preview.example',
        });
        expect(withoutPort.previewUrl('abc123', 3000)).toBe('https://abc123.preview.example');
        expect(withoutPort.previewPort('https://abc123.preview.example')).toBeNull();
        expect(() =>
            createSandboxFactory('code_sandbox', { previewBaseUrl: 'https://preview.example' }),
        ).toThrow('{id}');
    });
});
