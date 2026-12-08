import { createHash } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, test } from 'bun:test';

import { DEFAULT_ARCHIVE_EXCLUDES } from '@onlook/hive-sandbox-contract';

import { buildArchive } from '../src/archive';
import { Workspace } from '../src/paths';
import { withWorkspace } from './helpers';

describe('fs archive', () => {
    test('omits the default excludes and checks the gzip hash', async () => {
        await withWorkspace(async (dir) => {
            await writeFile(path.join(dir, 'keep.txt'), 'hello');
            await writeFile(path.join(dir, 'node_modules.txt'), 'not a directory');
            await mkdir(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
            await writeFile(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'skip');
            await mkdir(path.join(dir, 'nested', 'node_modules'), { recursive: true });
            await writeFile(path.join(dir, 'nested', 'node_modules', 'x.js'), 'skip');
            await mkdir(path.join(dir, '.git'), { recursive: true });
            await writeFile(path.join(dir, '.git', 'config'), 'skip');
            await mkdir(path.join(dir, '.next'), { recursive: true });
            await writeFile(path.join(dir, '.next', 'cache'), 'skip');
            await mkdir(path.join(dir, 'src', 'dist'), { recursive: true });
            await writeFile(path.join(dir, 'src', 'dist', 'out.js'), 'skip');
            await mkdir(path.join(dir, 'src', 'app'), { recursive: true });
            await writeFile(path.join(dir, 'src', 'app', 'page.tsx'), 'export {}\n');
            await mkdir(path.join(dir, 'public'), { recursive: true });
            await writeFile(path.join(dir, 'public', 'onlook-preload-script.js'), 'skip');
            await writeFile(path.join(dir, 'public', 'ok.svg'), '<svg/>');
            await symlink('keep.txt', path.join(dir, 'link.txt'));

            const workspace = await Workspace.open(dir);
            const built = await buildArchive(workspace, '', DEFAULT_ARCHIVE_EXCLUDES, 64);
            expect(built.gzip.length).toBeGreaterThan(0);
            expect(built.chunks.length).toBeGreaterThan(1);
            for (const chunk of built.chunks) {
                expect(chunk.length).toBeLessThanOrEqual(64);
            }
            const glued = Buffer.concat(built.chunks);
            expect(glued.equals(built.gzip)).toBe(true);
            expect(createHash('sha256').update(glued).digest('hex')).toBe(built.sha256);

            const names = tarNames(gunzipSync(glued));
            expect(names).toContain('keep.txt');
            expect(names).toContain('node_modules.txt');
            expect(names).toContain('src/app/page.tsx');
            expect(names).toContain('public/ok.svg');
            expect(names).toContain('link.txt');
            expect(
                names.some((name) => name === 'node_modules' || name.startsWith('node_modules/')),
            ).toBe(false);
            expect(names.some((name) => name.includes('node_modules/'))).toBe(false);
            expect(names.some((name) => name === '.git' || name.startsWith('.git/'))).toBe(false);
            expect(names.some((name) => name === '.next' || name.startsWith('.next/'))).toBe(false);
            expect(names).not.toContain('src/dist/out.js');
            expect(names).not.toContain('public/onlook-preload-script.js');

            const link = tarLink(gunzipSync(glued), 'link.txt');
            expect(link).toBe('keep.txt');
        });
    });
});

function tarNames(tar: Buffer): string[] {
    return readTar(tar).map((entry) => entry.name);
}

function tarLink(tar: Buffer, name: string): string | undefined {
    return readTar(tar).find((entry) => entry.name === name)?.linkname;
}

function readTar(tar: Buffer): { name: string; linkname?: string }[] {
    const entries: { name: string; linkname?: string }[] = [];
    let offset = 0;
    while (offset + 512 <= tar.length) {
        const header = tar.subarray(offset, offset + 512);
        offset += 512;
        if (header.every((byte) => byte === 0)) break;
        const name = field(header, 0, 100);
        const prefix = field(header, 345, 155);
        const full = prefix === '' ? name : `${prefix}/${name}`;
        const type = String.fromCharCode(header[156] ?? 0);
        const size = parseInt(field(header, 124, 12) || '0', 8);
        const linkname = type === '2' ? field(header, 157, 100) : undefined;
        entries.push({ name: full.replace(/\/$/, ''), linkname });
        if (type === '0' || type === '\0') {
            offset += Math.ceil(size / 512) * 512;
        }
    }
    return entries;
}

function field(header: Buffer, start: number, length: number): string {
    const bytes = header.subarray(start, start + length);
    const end = bytes.indexOf(0);
    const slice = end === -1 ? bytes : bytes.subarray(0, end);
    return slice.toString('utf8').trim();
}
