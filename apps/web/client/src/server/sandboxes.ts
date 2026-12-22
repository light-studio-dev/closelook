import { createSandboxFactory } from '@onlook/code-provider';
import type { Frame } from '@onlook/db';

import { env } from '@/env';

/** Creates and finds the sandboxes of the projects. CODE_PROVIDER says where they run. */
export const sandboxes = createSandboxFactory(env.CODE_PROVIDER, {
    previewBaseUrl: env.SANDBOX_PREVIEW_BASE_URL,
});

/** The port of the site, from the first frame that shows a sandbox. */
export function getPreviewPort(frames: Frame[]): number | null {
    for (const frame of frames) {
        const port = sandboxes.previewPort(frame.url);
        if (port !== null) return port;
    }
    return null;
}
