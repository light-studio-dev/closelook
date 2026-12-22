import type { CreateSessionOutput, Provider } from './types';
import type { SandboxBrowserSession } from '@codesandbox/sdk';
import { CodesandboxProvider } from './providers/codesandbox';

export interface SessionInput {
    sandboxId: string;
    userId?: string;
    keepActiveWhileConnected?: boolean;
    /** Asks the server, which starts the sandbox and answers with what `createSession` returned. */
    getSession: () => Promise<CreateSessionOutput | null>;
}

/** Only for the browser. It has no secrets, so the server hands it a session. */
export async function connectWithSession(input: SessionInput): Promise<Provider> {
    const { sandboxId, userId, keepActiveWhileConnected, getSession } = input;
    const provider = new CodesandboxProvider({
        sandboxId,
        userId,
        keepActiveWhileConnected,
        initClient: true,
        getSession: async () => (await getSession()) as SandboxBrowserSession | null,
    });
    await provider.initialize({});
    return provider;
}
