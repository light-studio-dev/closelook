import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { Templates } from '@onlook/models';
import { shortenUuid } from '@onlook/utility/src/id';

import { sandboxes } from '@/server/sandboxes';
import { createTRPCRouter, protectedProcedure } from '../../trpc';
import { listAccessibleSandboxIds, verifySandboxAccess } from './helper';

export const sandboxRouter = createTRPCRouter({
    create: protectedProcedure
        .input(
            z.object({
                title: z.string().optional(),
            }),
        )
        .mutation(async ({ input }) => {
            // Use the empty Next.js template
            const template = sandboxes.templates[Templates.EMPTY_NEXTJS];

            const newSandbox = await sandboxes.createProject({
                source: 'template',
                id: template.id,
                title: input.title || 'Onlook Test Sandbox',
                description: 'Test sandbox for Onlook sync engine',
                tags: ['onlook-test'],
            });

            return {
                sandboxId: newSandbox.id,
                previewUrl: sandboxes.previewUrl(newSandbox.id, template.port),
            };
        }),

    start: protectedProcedure
        .input(
            z.object({
                sandboxId: z.string(),
            }),
        )
        .mutation(async ({ input, ctx }) => {
            const userId = ctx.user.id;
            await verifySandboxAccess(ctx.db, userId, input.sandboxId);
            const provider = await sandboxes.connect({
                sandboxId: input.sandboxId,
                userId,
            });
            const session = await provider.createSession({
                args: {
                    id: shortenUuid(userId, 20),
                },
            });
            await provider.destroy();
            return session;
        }),
    hibernate: protectedProcedure
        .input(
            z.object({
                sandboxId: z.string(),
            }),
        )
        .mutation(async ({ input, ctx }) => {
            await verifySandboxAccess(ctx.db, ctx.user.id, input.sandboxId);
            const provider = await sandboxes.connect({ sandboxId: input.sandboxId });
            try {
                await provider.pauseProject({});
            } finally {
                await provider.destroy().catch(() => {});
            }
        }),
    list: protectedProcedure.input(z.object({ sandboxId: z.string() })).query(async ({ input, ctx }) => {
        await verifySandboxAccess(ctx.db, ctx.user.id, input.sandboxId);
        const provider = await sandboxes.connect({ sandboxId: input.sandboxId });
        const res = await provider.listProjects({});
        // TODO future iteration of code provider abstraction will need this code to be refactored
        if ('projects' in res) {
            // `listProjects` returns the entire account's sandboxes. Scope the
            // result to the caller's own so this can't enumerate other tenants'
            // sandboxes (the input id doesn't constrain the provider output).
            const accessible = await listAccessibleSandboxIds(ctx.db, ctx.user.id);
            const projectList = res.projects as Array<{ id: string }>;
            return projectList.filter((project) => accessible.has(project.id));
        }
        return [];
    }),
    previewUrl: protectedProcedure
        .input(z.object({ sandboxId: z.string(), port: z.number().default(3000) }))
        .query(({ input }) => sandboxes.previewUrl(input.sandboxId, input.port)),
    fork: protectedProcedure
        .input(
            z.object({
                template: z.enum(Templates),
                /** Of the site, when it is not the port of the template. */
                port: z.number().optional(),
                config: z
                    .object({
                        title: z.string().optional(),
                        tags: z.array(z.string()).optional(),
                    })
                    .optional(),
            }),
        )
        .mutation(async ({ input }) => {
            // Takes the name of a template and no sandbox id, so nobody can clone the
            // source tree of another user's project.
            const template = sandboxes.templates[input.template];
            const MAX_RETRY_ATTEMPTS = 3;
            let lastError: Error | null = null;

            for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
                try {
                    const sandbox = await sandboxes.createProject({
                        source: 'template',
                        id: template.id,

                        // Metadata
                        title: input.config?.title,
                        tags: input.config?.tags,
                    });

                    const previewUrl = sandboxes.previewUrl(
                        sandbox.id,
                        input.port ?? template.port,
                    );

                    return {
                        sandboxId: sandbox.id,
                        previewUrl,
                    };
                } catch (error) {
                    lastError = error instanceof Error ? error : new Error(String(error));

                    if (attempt < MAX_RETRY_ATTEMPTS) {
                        await new Promise((resolve) =>
                            setTimeout(resolve, Math.pow(2, attempt) * 1000),
                        );
                    }
                }
            }

            throw new TRPCError({
                code: 'INTERNAL_SERVER_ERROR',
                message: `Failed to create sandbox after ${MAX_RETRY_ATTEMPTS} attempts: ${lastError?.message}`,
                cause: lastError,
            });
        }),
    delete: protectedProcedure
        .input(
            z.object({
                sandboxId: z.string(),
            }),
        )
        .mutation(async ({ input, ctx }) => {
            await verifySandboxAccess(ctx.db, ctx.user.id, input.sandboxId);
            const provider = await sandboxes.connect({ sandboxId: input.sandboxId });
            try {
                await provider.stopProject({});
            } finally {
                await provider.destroy().catch(() => {});
            }
        }),
    createFromGitHub: protectedProcedure
        .input(
            z.object({
                repoUrl: z.string(),
                branch: z.string(),
            }),
        )
        .mutation(async ({ input }) => {
            const MAX_RETRY_ATTEMPTS = 3;
            const DEFAULT_PORT = 3000;
            let lastError: Error | null = null;

            for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
                try {
                    const sandbox = await sandboxes.createProjectFromGit({
                        repoUrl: input.repoUrl,
                        branch: input.branch,
                    });

                    const previewUrl = sandboxes.previewUrl(sandbox.id, DEFAULT_PORT);

                    return {
                        sandboxId: sandbox.id,
                        previewUrl,
                    };
                } catch (error) {
                    lastError = error instanceof Error ? error : new Error(String(error));

                    if (attempt < MAX_RETRY_ATTEMPTS) {
                        await new Promise((resolve) =>
                            setTimeout(resolve, Math.pow(2, attempt) * 1000),
                        );
                    }
                }
            }

            throw new TRPCError({
                code: 'INTERNAL_SERVER_ERROR',
                message: `Failed to create GitHub sandbox after ${MAX_RETRY_ATTEMPTS} attempts: ${lastError?.message}`,
                cause: lastError,
            });
        }),
});
