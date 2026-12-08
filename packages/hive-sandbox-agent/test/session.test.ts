import { describe, expect, test } from 'bun:test';

import { WS_CLOSE_CODE } from '@onlook/hive-sandbox-contract';

import { readPresentedCredentials, signSessionToken, verifySessionToken } from '../src/session';
import { SANDBOX_ID, SECRET } from './helpers';

const PAYLOAD = {
    v: 1 as const,
    sid: 'sbx01234567',
    iat: 1733680000,
    exp: 1733683600,
};

const CONTROL =
    'hs1.eyJ2IjoxLCJzaWQiOiJzYngwMTIzNDU2NyIsImlhdCI6MTczMzY4MDAwMCwiZXhwIjoxNzMzNjgzNjAwfQ.6F57owEKZul7aMp_Phva6N0wAzK1Rs_z-L3-gSu6CBg';

describe('session token', () => {
    test('matches the spec control vector', () => {
        expect(signSessionToken('test-secret', PAYLOAD)).toBe(CONTROL);
        const checked = verifySessionToken(CONTROL, {
            secret: 'test-secret',
            sandboxId: SANDBOX_ID,
            nowSeconds: 1733680000,
            skewSeconds: 30,
        });
        expect(checked.ok).toBe(true);
    });

    test('rejects a bad signature, expiry outside the skew, and another sandbox', () => {
        const wrongSecret = verifySessionToken(CONTROL, {
            secret: 'other-secret',
            sandboxId: SANDBOX_ID,
            nowSeconds: 1733680000,
            skewSeconds: 30,
        });
        expect(wrongSecret.ok).toBe(false);
        if (!wrongSecret.ok) expect(wrongSecret.closeCode).toBe(WS_CLOSE_CODE.unauthorized);

        const expired = verifySessionToken(CONTROL, {
            secret: SECRET,
            sandboxId: SANDBOX_ID,
            nowSeconds: 1733683600 + 31,
            skewSeconds: 30,
        });
        expect(expired.ok).toBe(false);

        const early = verifySessionToken(CONTROL, {
            secret: SECRET,
            sandboxId: SANDBOX_ID,
            nowSeconds: 1733680000 - 31,
            skewSeconds: 30,
        });
        expect(early.ok).toBe(false);

        const withinSkew = verifySessionToken(CONTROL, {
            secret: SECRET,
            sandboxId: SANDBOX_ID,
            nowSeconds: 1733683600 + 30,
            skewSeconds: 30,
        });
        expect(withinSkew.ok).toBe(true);

        const other = signSessionToken(SECRET, { ...PAYLOAD, sid: 'sbx89abcdef' });
        const mismatch = verifySessionToken(other, {
            secret: SECRET,
            sandboxId: SANDBOX_ID,
            nowSeconds: 1733680000,
            skewSeconds: 30,
        });
        expect(mismatch.ok).toBe(false);
        if (!mismatch.ok) expect(mismatch.closeCode).toBe(WS_CLOSE_CODE.sandboxMismatch);
    });

    test('rejects a malformed token and a protocol version other than 1', () => {
        const malformed = verifySessionToken('hs1.not-a-token', {
            secret: SECRET,
            sandboxId: SANDBOX_ID,
            nowSeconds: 1733680000,
            skewSeconds: 30,
        });
        expect(malformed.ok).toBe(false);

        const missing = readPresentedCredentials(new URL('ws://localhost/_agent'), null);
        expect(missing.ok).toBe(false);

        const version = readPresentedCredentials(
            new URL(`ws://localhost/_agent?v=2&token=${CONTROL}`),
            null,
        );
        expect(version.ok).toBe(false);
        if (!version.ok) expect(version.closeCode).toBe(WS_CLOSE_CODE.unsupportedVersion);

        const both = readPresentedCredentials(
            new URL('ws://localhost/_agent?token=one'),
            'Bearer two',
        );
        expect(both.ok).toBe(false);

        const header = readPresentedCredentials(
            new URL('ws://localhost/_agent'),
            `Bearer ${CONTROL}`,
        );
        expect(header.ok).toBe(true);
    });
});
