import { CodeSandbox } from '@codesandbox/sdk';

import type { SandboxTemplate } from '@onlook/models';
import { Templates } from '@onlook/models';

import type { SandboxFactory, SandboxFactoryOptions } from '../../factory';
import { CodesandboxProvider } from '.';
import { previewAddress } from '../../preview-url';

const PREVIEW_URL = 'https://{id}-{port}.csb.app';
const GIT_TIMEOUT_MS = 30_000;

const TEMPLATES: Record<Templates, SandboxTemplate> = {
    [Templates.BLANK]: { id: 'xzsy8c', port: 3000 },
    [Templates.EMPTY_NEXTJS]: { id: 'pt_EphPmsurimGCQdiB44wa7s', port: 3000 },
};

export function createCodesandboxFactory(options: SandboxFactoryOptions): SandboxFactory {
    const address = previewAddress(options.previewBaseUrl ?? PREVIEW_URL);
    return {
        templates: TEMPLATES,
        previewUrl: address.build,
        previewPort: address.port,
        async createProject({ id, title, description, tags }) {
            const sandbox = await new CodeSandbox().sandboxes.create({
                id,
                source: 'template',
                title,
                description,
                tags,
            });
            return { id: sandbox.id };
        },
        async createProjectFromGit({ repoUrl, branch }) {
            const created = new CodeSandbox().sandboxes.create({
                source: 'git',
                url: repoUrl,
                branch,
                async setup(session) {
                    await session.setup.run();
                },
            });
            const timeout = new Promise<never>((_, reject) => {
                setTimeout(() => {
                    reject(new Error('Repository access timeout'));
                }, GIT_TIMEOUT_MS);
            });
            const sandbox = await Promise.race([created, timeout]);
            return { id: sandbox.id };
        },
        async connect(input) {
            const provider = new CodesandboxProvider(input);
            await provider.initialize({});
            return provider;
        },
    };
}
