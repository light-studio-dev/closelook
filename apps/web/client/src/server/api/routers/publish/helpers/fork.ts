import { sandboxes } from '@/server/sandboxes';
import type { Provider } from '@onlook/code-provider';

export async function forkBuildSandbox(
    sandboxId: string,
    userId: string,
    deploymentId: string,
): Promise<{ provider: Provider; sandboxId: string }> {
    const project = await sandboxes.createProject({
        source: 'template',
        id: sandboxId,
        title: 'Deployment Fork of ' + sandboxId,
        description: 'Forked sandbox for deployment',
        tags: ['deployment', 'preview', userId, deploymentId],
    });

    const forkedProvider = await sandboxes.connect({
        sandboxId: project.id,
        userId,
        initClient: true,
    });

    return {
        provider: forkedProvider,
        sandboxId: project.id,
    };
}
