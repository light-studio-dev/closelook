import { watch as fsWatch } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { FSWatcher, Stats } from 'node:fs';

import type { FsWatchEventParams } from '@onlook/hive-sandbox-contract';

import type { Workspace } from './paths';
import { AgentError, fsErrorCode } from './errors';
import { isExcluded, isHiveTempName } from './paths';

export type WatchDiff =
    | { type: 'add' | 'change' | 'remove'; paths: string[] }
    | { type: 'rename'; paths: [string, string] };

export interface Snap {
    ino: number;
    dev: number;
    size: number;
    mtimeMs: number;
    kind: 'file' | 'directory' | 'symlink';
}

/**
 * One event per changed path. A `change` with exactly two paths is a rename
 * in the sync engine, so unrelated edits must not share one `change` event.
 * A directory rename covers its children and is emitted once.
 */
export function diffSnapshots(
    prev: ReadonlyMap<string, Snap>,
    next: ReadonlyMap<string, Snap>,
): WatchDiff[] {
    const inodeAt = new Map<string, string>();
    for (const [filePath, snap] of next) {
        // ino 0 is not unique (some filesystems report it for every file).
        if (snap.ino !== 0) inodeAt.set(inodeKey(snap), filePath);
    }

    const removed: string[] = [];
    const changed: string[] = [];
    const renames: [string, string][] = [];
    const renameTargets = new Set<string>();

    for (const [filePath, old] of prev) {
        const current = next.get(filePath);
        if (current !== undefined) {
            if (!sameEntry(old, current)) changed.push(filePath);
            continue;
        }
        const movedTo = old.ino === 0 ? undefined : inodeAt.get(inodeKey(old));
        const moved = movedTo === undefined ? undefined : next.get(movedTo);
        // A reused inode (delete + create in one poll) is not a rename unless
        // type, size and mtime all match. Otherwise the sync engine would move
        // the wrong file.
        if (
            movedTo !== undefined &&
            moved !== undefined &&
            !prev.has(movedTo) &&
            old.kind === moved.kind &&
            old.size === moved.size &&
            old.mtimeMs === moved.mtimeMs
        ) {
            renames.push([filePath, movedTo]);
            renameTargets.add(movedTo);
            continue;
        }
        removed.push(filePath);
    }

    const added: string[] = [];
    for (const filePath of next.keys()) {
        if (!prev.has(filePath) && !renameTargets.has(filePath)) added.push(filePath);
    }

    const events: WatchDiff[] = [];
    const prunedRemoves = dropCoveredChildren(removed);
    if (prunedRemoves.length > 0) {
        events.push({ type: 'remove', paths: prunedRemoves.sort() });
    }
    for (const pair of collapseRenames(renames)) {
        events.push({ type: 'rename', paths: pair });
    }
    if (added.length > 0) events.push({ type: 'add', paths: added.sort() });
    for (const filePath of changed.sort()) {
        events.push({ type: 'change', paths: [filePath] });
    }
    return events;
}

function sameEntry(old: Snap, current: Snap): boolean {
    if (old.kind === 'directory' && current.kind === 'directory') {
        return old.ino === current.ino && old.dev === current.dev;
    }
    return (
        old.ino === current.ino &&
        old.dev === current.dev &&
        old.size === current.size &&
        old.mtimeMs === current.mtimeMs &&
        old.kind === current.kind
    );
}

function inodeKey(snap: Snap): string {
    return `${String(snap.dev)}:${String(snap.ino)}`;
}

function collapseRenames(renames: [string, string][]): [string, string][] {
    const ordered = [...renames].sort((a, b) => a[0].length - b[0].length);
    const kept: [string, string][] = [];
    for (const pair of ordered) {
        const from = pair[0];
        const covered = kept.some(
            (parent) => from === parent[0] || from.startsWith(`${parent[0]}/`),
        );
        if (!covered) kept.push(pair);
    }
    return kept;
}

function dropCoveredChildren(paths: string[]): string[] {
    const present = new Set(paths);
    return paths.filter((filePath) => {
        const parts = filePath.split('/');
        for (let i = 1; i < parts.length; i++) {
            const ancestor = parts.slice(0, i).join('/');
            if (present.has(ancestor)) return false;
        }
        return true;
    });
}

export interface WatchSubscription {
    id: string;
    socketId: string;
}

export interface WatchHubOptions {
    workspace: Workspace;
    polling: boolean;
    pollMs: number;
    native: boolean;
}

interface LiveWatch {
    id: string;
    socketId: string;
    rootRelative: string;
    rootAbsolute: string;
    recursive: boolean;
    excludes: string[];
    snapshot: Map<string, Snap>;
    timer: ReturnType<typeof setInterval> | null;
    native: FSWatcher | null;
    scanning: boolean;
    queued: boolean;
    onEvent: (event: FsWatchEventParams) => void | Promise<void>;
}

/**
 * File watcher. When polling is on, a scan at `pollMs` is the source of truth
 * (Windows bind mounts drop inotify). Native watch, when it works, only asks
 * for an earlier scan. A write is visible within two poll intervals.
 */
export class WatchHub {
    private readonly watches = new Map<string, LiveWatch>();
    private seq = 0;

    constructor(private readonly options: WatchHubOptions) {}

    async add(
        socketId: string,
        input: string,
        recursive: boolean,
        excludes: string[],
        onEvent: (event: FsWatchEventParams) => void | Promise<void>,
    ): Promise<string> {
        const located = await this.options.workspace.resolve(input);
        let info: Stats;
        try {
            info = await lstat(located.absolute);
        } catch (error) {
            if (fsErrorCode(error) === 'ENOENT') {
                throw new AgentError('not_found', 'Not found', { path: input });
            }
            throw error;
        }
        if (!info.isDirectory() && !info.isFile() && !info.isSymbolicLink()) {
            throw new AgentError('not_found', 'Not found', { path: input });
        }
        const effectiveExcludes = pollingExcludes(located.relative, excludes);
        const snapshot = await takeSnapshot(
            located.absolute,
            located.relative,
            recursive,
            effectiveExcludes,
        );
        this.seq += 1;
        const id = `w${String(this.seq)}`;
        const live: LiveWatch = {
            id,
            socketId,
            rootRelative: located.relative,
            rootAbsolute: located.absolute,
            recursive,
            excludes: effectiveExcludes,
            snapshot,
            timer: null,
            native: null,
            scanning: false,
            queued: false,
            onEvent,
        };
        this.watches.set(id, live);
        if (this.options.polling) {
            live.timer = setInterval(() => {
                void this.scan(live);
            }, this.options.pollMs);
        }
        if (this.options.native) this.attachNative(live, info.isDirectory());
        return id;
    }

    remove(socketId: string, watchId: string): void {
        const live = this.watches.get(watchId);
        if (live?.socketId !== socketId) {
            throw new AgentError('not_found', 'Watch not found', { path: watchId });
        }
        this.dispose(live);
        this.watches.delete(watchId);
    }

    closeSocket(socketId: string): void {
        for (const live of this.watches.values()) {
            if (live.socketId !== socketId) continue;
            this.dispose(live);
            this.watches.delete(live.id);
        }
    }

    closeAll(): void {
        for (const live of this.watches.values()) this.dispose(live);
        this.watches.clear();
    }

    private attachNative(live: LiveWatch, directory: boolean): void {
        try {
            live.native = fsWatch(
                live.rootAbsolute,
                { recursive: directory && live.recursive },
                () => {
                    this.schedule(live);
                },
            );
            live.native.on('error', () => {
                live.native?.close();
                live.native = null;
            });
        } catch {
            live.native = null;
        }
    }

    private schedule(live: LiveWatch): void {
        setTimeout(() => {
            void this.scan(live);
        }, 20);
    }

    private async scan(live: LiveWatch): Promise<void> {
        if (!this.watches.has(live.id)) return;
        if (live.scanning) {
            live.queued = true;
            return;
        }
        live.scanning = true;
        const started = Date.now();
        try {
            const next = await takeSnapshot(
                live.rootAbsolute,
                live.rootRelative,
                live.recursive,
                live.excludes,
            );
            const events = diffSnapshots(live.snapshot, next).map((event) =>
                withWatchId(live.id, event),
            );
            live.snapshot = next;
            if (!this.watches.has(live.id)) return;
            for (const event of events) await live.onEvent(event);
        } catch (error) {
            console.error('hive-sandbox-agent: watch scan failed', error);
        } finally {
            live.scanning = false;
            const elapsed = Date.now() - started;
            if (live.queued && this.watches.has(live.id)) {
                live.queued = false;
                // A scan that already outlasted the interval should not start
                // another one immediately; the timer will fire again.
                if (elapsed < this.options.pollMs) void this.scan(live);
            }
        }
    }

    private dispose(live: LiveWatch): void {
        if (live.timer !== null) clearInterval(live.timer);
        live.timer = null;
        live.native?.close();
        live.native = null;
    }
}

async function takeSnapshot(
    rootAbsolute: string,
    rootRelative: string,
    recursive: boolean,
    excludes: readonly string[],
): Promise<Map<string, Snap>> {
    const map = new Map<string, Snap>();
    let info: Stats;
    try {
        info = await lstat(rootAbsolute);
    } catch (error) {
        if (fsErrorCode(error) === 'ENOENT') return map;
        throw error;
    }
    if (!info.isDirectory()) {
        if (rootRelative !== '' && !isExcluded(rootRelative, excludes)) {
            map.set(rootRelative, toSnap(info));
        }
        return map;
    }
    await walk(rootAbsolute, rootRelative, rootRelative, recursive, excludes, map);
    return map;
}

async function walk(
    absolute: string,
    relative: string,
    watchRoot: string,
    recursive: boolean,
    excludes: readonly string[],
    map: Map<string, Snap>,
): Promise<void> {
    let names: string[];
    try {
        names = await readdir(absolute);
    } catch (error) {
        if (fsErrorCode(error) === 'ENOENT' || fsErrorCode(error) === 'ENOTDIR') return;
        throw error;
    }
    const descendChildren = relative === watchRoot ? true : recursive;
    if (!descendChildren) return;
    for (const name of names) {
        const childRelative = relative === '' ? name : `${relative}/${name}`;
        if (isHiveTempName(name) || isExcluded(childRelative, excludes)) continue;
        const childAbsolute = path.join(absolute, name);
        let info: Stats;
        try {
            info = await lstat(childAbsolute);
        } catch (error) {
            if (fsErrorCode(error) === 'ENOENT') continue;
            throw error;
        }
        map.set(childRelative, toSnap(info));
        if (info.isDirectory() && !info.isSymbolicLink() && recursive) {
            await walk(childAbsolute, childRelative, watchRoot, recursive, excludes, map);
        }
    }
}

/** Polling always skips these, even when the caller sends no excludes. */
const POLL_EXCLUDES = ['node_modules', '.next'] as const;

function pollingExcludes(rootRelative: string, excludes: readonly string[]): string[] {
    const extra = POLL_EXCLUDES.filter((name) => {
        if (rootRelative === name) return false;
        if (rootRelative.startsWith(`${name}/`)) return false;
        return true;
    });
    return [...new Set([...excludes, ...extra])];
}

function withWatchId(watchId: string, event: WatchDiff): FsWatchEventParams {
    if (event.type === 'rename') {
        return { watchId, type: 'rename', paths: event.paths };
    }
    return { watchId, type: event.type, paths: event.paths };
}

function toSnap(info: Stats): Snap {
    const kind = info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'directory' : 'file';
    return {
        ino: info.ino,
        dev: info.dev,
        size: info.size,
        mtimeMs: Math.round(info.mtimeMs),
        kind,
    };
}
