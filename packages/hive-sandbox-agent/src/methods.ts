import type { FsWriteParams } from '@onlook/hive-sandbox-contract';

import type { RpcRouter } from './rpc';
import { writeArchive } from './archive';
import { AgentError } from './errors';
import {
    copyWorkspacePath,
    encodeWriteBytes,
    listWorkspaceDirectory,
    makeWorkspaceDirectory,
    readWorkspaceFile,
    removeWorkspacePath,
    renameWorkspacePath,
    statWorkspaceFile,
    writeWorkspaceFile,
} from './files';
import { optionalBoolean, optionalStringList, requiredString, requireObject } from './rpc';

let transferSeq = 0;

export function registerFileMethods(router: RpcRouter): void {
    router.register('fs.read', async (params, ctx) => {
        const path = requiredString(requireObject(params), 'path');
        return readWorkspaceFile(ctx.workspace, path, ctx.config.binarySniffBytes);
    });

    router.register('fs.write', async (params, ctx) => {
        const write = readWriteParams(params);
        const bytes = encodeWriteBytes(write.type, write.content);
        return writeWorkspaceFile(ctx.workspace, write.path, bytes, write.overwrite);
    });

    router.register('fs.stat', async (params, ctx) => {
        const path = requiredString(requireObject(params), 'path');
        return statWorkspaceFile(ctx.workspace, path);
    });

    router.register('fs.list', async (params, ctx) => {
        const path = requiredString(requireObject(params), 'path');
        return listWorkspaceDirectory(ctx.workspace, path);
    });

    router.register('fs.rename', async (params, ctx) => {
        const record = requireObject(params);
        return renameWorkspacePath(
            ctx.workspace,
            requiredString(record, 'oldPath'),
            requiredString(record, 'newPath'),
        );
    });

    router.register('fs.copy', async (params, ctx) => {
        const record = requireObject(params);
        return copyWorkspacePath(
            ctx.workspace,
            requiredString(record, 'sourcePath'),
            requiredString(record, 'targetPath'),
            optionalBoolean(record, 'recursive') ?? false,
            optionalBoolean(record, 'overwrite') ?? false,
        );
    });

    router.register('fs.remove', async (params, ctx) => {
        const record = requireObject(params);
        return removeWorkspacePath(
            ctx.workspace,
            requiredString(record, 'path'),
            optionalBoolean(record, 'recursive') ?? false,
        );
    });

    router.register('fs.mkdir', async (params, ctx) => {
        const path = requiredString(requireObject(params), 'path');
        return makeWorkspaceDirectory(ctx.workspace, path);
    });

    router.register('fs.archive', async (params, ctx) => {
        const record = requireObject(params);
        const path = requiredString(record, 'path');
        const located = await ctx.workspace.resolve(path);
        transferSeq += 1;
        const transferId = `t${String(transferSeq)}`;
        let index = 0;
        const summary = await writeArchive(
            ctx.workspace,
            located.relative,
            optionalStringList(record, 'excludes'),
            ctx.config.archiveChunkBytes,
            async (chunk) => {
                await ctx.notify('fs.archive.chunk', {
                    id: ctx.requestId,
                    transferId,
                    index,
                    data: chunk.toString('base64'),
                });
                index += 1;
            },
        );
        return {
            transferId,
            format: 'tar' as const,
            encoding: 'gzip' as const,
            byteLength: summary.byteLength,
            sha256: summary.sha256,
            chunkCount: summary.chunkCount,
        };
    });

    router.register('fs.watch', async (params, ctx) => {
        const record = requireObject(params);
        const watchId = await ctx.watches.add(
            ctx.socketId,
            requiredString(record, 'path'),
            optionalBoolean(record, 'recursive') ?? false,
            optionalStringList(record, 'excludes') ?? [],
            (event) => ctx.notify('fs.watch.event', event),
        );
        return { watchId };
    });

    router.register('fs.unwatch', async (params, ctx) => {
        const watchId = requiredString(requireObject(params), 'watchId');
        ctx.watches.remove(ctx.socketId, watchId);
        return { ok: true as const };
    });
}

function readWriteParams(params: unknown): FsWriteParams & { overwrite: boolean } {
    const record = requireObject(params);
    const path = requiredString(record, 'path');
    const content = requiredString(record, 'content');
    const overwrite = optionalBoolean(record, 'overwrite') ?? true;
    const type = record.type;
    if (type === 'text') return { path, type, content, overwrite };
    if (type === 'binary') {
        if (record.encoding !== 'base64') {
            throw new AgentError('invalid_params', 'Expected encoding base64');
        }
        return { path, type, encoding: 'base64', content, overwrite };
    }
    throw new AgentError('invalid_params', 'Expected type text or binary');
}
