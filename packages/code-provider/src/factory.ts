import type { SandboxTemplate, Templates } from '@onlook/models';

import type {
    CreateProjectFromGitInput,
    CreateProjectInput,
    CreateProjectOutput,
    Provider,
} from './types';
import { CodeProvider } from './providers';
import { createCodesandboxFactory } from './providers/codesandbox/factory';

export interface ConnectInput {
    sandboxId: string;
    userId?: string;
    /** Also connects for files and commands. Sessions, sleep and stop do not need it. */
    initClient?: boolean;
}

/**
 * What the server does with sandboxes before it has a `Provider` for one of them.
 * Every kind of sandbox has its own, and the rest of Closelook does not know which one it uses.
 */
export interface SandboxFactory {
    /** What a new project can start from. */
    templates: Record<Templates, SandboxTemplate>;
    createProject(input: CreateProjectInput): Promise<CreateProjectOutput>;
    createProjectFromGit(input: CreateProjectFromGitInput): Promise<CreateProjectOutput>;
    /** Wakes the sandbox when it sleeps. */
    connect(input: ConnectInput): Promise<Provider>;
    previewUrl(sandboxId: string, port: number): string;
    /** The port in the address of a preview. Null when there is none in it. */
    previewPort(url: string): number | null;
}

export interface SandboxFactoryOptions {
    /** Replaces the address that the provider uses by itself. */
    previewBaseUrl?: string;
}

const factories: Partial<Record<CodeProvider, (options: SandboxFactoryOptions) => SandboxFactory>> =
    {
        [CodeProvider.CodeSandbox]: createCodesandboxFactory,
    };

/** Only for the server, because the providers use their secrets here. */
export function createSandboxFactory(
    provider: `${CodeProvider}` = CodeProvider.CodeSandbox,
    options: SandboxFactoryOptions = {},
): SandboxFactory {
    const create = factories[provider];
    if (create === undefined) {
        throw new Error(`Closelook cannot create sandboxes with CODE_PROVIDER=${provider}`);
    }
    return create(options);
}
