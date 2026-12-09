/** Keeps the tail of a stream, counted in UTF-8 bytes. */
export class OutputBuffer {
    private text = '';

    constructor(private readonly maxBytes: number) {}

    append(chunk: string): void {
        if (chunk === '') return;
        this.text += chunk;
        if (Buffer.byteLength(this.text, 'utf8') <= this.maxBytes) return;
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
    }

    toString(): string {
        return this.text;
    }
}
