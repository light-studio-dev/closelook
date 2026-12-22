import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface SandboxRecord {
    id: string;
    /** Signs the session tokens and activity reports of this sandbox. Never goes into an answer. */
    secret: string;
    hostPath: string;
    title?: string;
    templateId?: string;
    tags?: string[];
    createdAt: string;
    updatedAt: string;
    lastActivityAt: string | null;
    lastActiveConnections: number | null;
    diskLimitEnforced: boolean;
}

const VERSION = 1;

/** The list of sandboxes, kept in memory and written to `state.json` after every change. */
export class StateStore {
    private writing: Promise<void> = Promise.resolve();

    private constructor(
        private readonly file: string,
        private readonly records: Map<string, SandboxRecord>,
    ) {}

    /** Throws when the file is there but cannot be read. It is the only copy of the list. */
    static async open(dir: string): Promise<StateStore> {
        await mkdir(dir, { recursive: true });
        const file = path.join(dir, 'state.json');
        let text: string;
        try {
            text = await readFile(file, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            return new StateStore(file, new Map());
        }
        let state: { version?: unknown; sandboxes?: unknown };
        try {
            state = JSON.parse(text) as typeof state;
        } catch {
            throw new Error(`The list of sandboxes is damaged: ${file}`);
        }
        if (state.version !== VERSION || !Array.isArray(state.sandboxes)) {
            throw new Error(`The list of sandboxes has another format: ${file}`);
        }
        const records = state.sandboxes as SandboxRecord[];
        return new StateStore(file, new Map(records.map((record) => [record.id, record])));
    }

    list(): SandboxRecord[] {
        return [...this.records.values()];
    }

    get(id: string): SandboxRecord | undefined {
        return this.records.get(id);
    }

    put(record: SandboxRecord): Promise<void> {
        this.records.set(record.id, record);
        return this.save();
    }

    /** Changes only the given fields, so that two changes at once do not undo each other. */
    update(id: string, changes: Partial<SandboxRecord>): Promise<void> {
        const record = this.records.get(id);
        if (record === undefined) return Promise.resolve();
        return this.put({ ...record, ...changes });
    }

    delete(id: string): Promise<void> {
        this.records.delete(id);
        return this.save();
    }

    private save(): Promise<void> {
        const text = JSON.stringify({ version: VERSION, sandboxes: this.list() }, null, 2);
        const temporary = `${this.file}.tmp`;
        const write = async () => {
            await writeFile(temporary, text, { mode: 0o600 });
            await rename(temporary, this.file);
        };
        this.writing = this.writing.then(write, write);
        return this.writing;
    }
}
