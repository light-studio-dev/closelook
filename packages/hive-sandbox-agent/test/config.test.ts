import { describe, expect, test } from 'bun:test';

import { loadConfigFromEnv } from '../src/config';

const ENV = { SANDBOX_ID: 'sbx01234567', SANDBOX_SESSION_SECRET: 'secret' };

describe('settings', () => {
    test('without a preview host the agent answers only for the default one', () => {
        for (const env of [ENV, { ...ENV, SANDBOX_PREVIEW_HOST: '' }]) {
            const loaded = loadConfigFromEnv(env);
            if (!loaded.ok) throw new Error(loaded.reason);
            expect(loaded.config.previewHost).toBe('sbx01234567.sbx.localhost');
        }
    });

    test('takes the host name from SANDBOX_PREVIEW_HOST', () => {
        const loaded = loadConfigFromEnv({ ...ENV, SANDBOX_PREVIEW_HOST: 'demo.example:443' });
        if (!loaded.ok) throw new Error(loaded.reason);
        expect(loaded.config.previewHost).toBe('demo.example');
    });
});
