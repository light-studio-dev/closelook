import { DEFAULT_BINARY_EXTENSIONS } from '@onlook/hive-sandbox-contract';

import { AgentError } from './errors';

/**
 * Binary when the extension is in the contract list, or the sniffed prefix
 * contains a NUL byte. SVG is not in the list and stays text.
 */
export function isBinaryFile(relativePath: string, bytes: Buffer, sniffBytes: number): boolean {
    const lower = relativePath.toLowerCase();
    for (const extension of DEFAULT_BINARY_EXTENSIONS) {
        if (lower.endsWith(extension)) return true;
    }
    const sniff = bytes.subarray(0, sniffBytes);
    return sniff.includes(0);
}

export function decodeBase64(content: string): Buffer {
    if (content.length === 0) return Buffer.alloc(0);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(content)) {
        throw new AgentError('invalid_params', 'Invalid base64 content');
    }
    return Buffer.from(content, 'base64');
}
