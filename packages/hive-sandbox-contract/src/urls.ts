import { HIVE_SANDBOX_DEFAULTS, SANDBOX_ID_PATTERN } from './config';

const SANDBOX_ID_RE = new RegExp(SANDBOX_ID_PATTERN);

export function isSandboxId(id: string): boolean {
    return SANDBOX_ID_RE.test(id);
}

export interface PreviewUrlOptions {
    template?: string;
    port?: number;
}

/**
 * Replaces `{id}` and, when present, `{port}` in the preview template.
 * `{port}` is the gateway port, not the in-container dev port.
 */
export function buildPreviewUrl(sandboxId: string, options: PreviewUrlOptions = {}): string {
    if (!isSandboxId(sandboxId)) {
        throw new Error(`Invalid sandbox id: ${sandboxId}`);
    }
    const template = options.template ?? HIVE_SANDBOX_DEFAULTS.previewBaseUrl;
    if (!template.includes('{id}')) {
        throw new Error('Preview URL template must contain {id}');
    }
    const port = options.port ?? HIVE_SANDBOX_DEFAULTS.gatewayPort;
    const url = template.replaceAll('{id}', sandboxId).replaceAll('{port}', String(port));
    if (url.includes('{') || url.includes('}')) {
        throw new Error('Preview URL template has a leftover or malformed placeholder');
    }
    return url;
}

/**
 * Same origin as the preview URL, with the scheme switched to ws/wss and the path set to the agent path.
 */
export function buildAgentUrl(
    previewUrl: string,
    agentPath: string = HIVE_SANDBOX_DEFAULTS.agentPath,
): string {
    const url = new URL(previewUrl);
    if (url.protocol === 'http:') {
        url.protocol = 'ws:';
    } else if (url.protocol === 'https:') {
        url.protocol = 'wss:';
    } else {
        throw new Error(`Unsupported preview protocol: ${url.protocol}`);
    }
    url.pathname = agentPath;
    url.search = '';
    url.hash = '';
    return url.toString();
}

export function containerName(
    sandboxId: string,
    prefix: string = HIVE_SANDBOX_DEFAULTS.containerPrefix,
): string {
    if (!isSandboxId(sandboxId)) {
        throw new Error(`Invalid sandbox id: ${sandboxId}`);
    }
    return `${prefix}${sandboxId}`;
}

/** Hostname the agent expects, derived from a built preview URL. */
export function previewHostname(previewUrl: string): string {
    return new URL(previewUrl).hostname;
}
