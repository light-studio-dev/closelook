/** Keeps the tail of a stream, counted in UTF-8 bytes. */
export class OutputBuffer {
    private text = '';
    private dropped = false;

    constructor(private readonly maxBytes: number) {}

    /** True once a byte was discarded to keep the tail inside `maxBytes`. */
    get truncated(): boolean {
        return this.dropped;
    }

    append(chunk: string): void {
        if (chunk === '') return;
        this.text += chunk;
        if (Buffer.byteLength(this.text, 'utf8') <= this.maxBytes) return;
        this.dropped = true;
        const bytes = Buffer.from(this.text, 'utf8');
        let start = bytes.length - this.maxBytes;
        while (start < bytes.length) {
            const byte = bytes[start];
            // Skip a UTF-8 continuation so the tail stays valid text.
            if (byte === undefined || (byte & 0b1100_0000) !== 0b1000_0000) break;
            start += 1;
        }
        this.text = bytes.subarray(start).toString('utf8');
    }

    clear(): void {
        this.text = '';
        this.dropped = false;
    }

    toString(): string {
        return this.text;
    }
}
