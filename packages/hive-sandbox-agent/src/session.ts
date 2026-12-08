import { createHmac, timingSafeEqual } from 'node:crypto';

import type { SessionTokenPayload, WsCloseCode } from '@onlook/hive-sandbox-contract';
import {
    AGENT_PROTOCOL_QUERY_PARAM,
    AGENT_TOKEN_QUERY_PARAM,
    HIVE_SANDBOX_PROTOCOL_VERSION,
    SESSION_TOKEN_PREFIX,
    WS_CLOSE_CODE,
} from '@onlook/hive-sandbox-contract';

export interface SessionCheckOk {
    ok: true;
    payload: SessionTokenPayload;
}

export interface SessionCheckRejected {
    ok: false;
    closeCode: WsCloseCode;
    message: string;
}

export type SessionCheck = SessionCheckOk | SessionCheckRejected;

const UNAUTHORIZED: SessionCheckRejected = {
    ok: false,
    closeCode: WS_CLOSE_CODE.unauthorized,
    message: 'Session token rejected',
};

/**
 * Serialize the payload in the order the manager signs: v, sid, iat, exp, then sub.
 * Verification does not rebuild this string; it checks the HMAC over the raw segment.
 */
export function serializeSessionPayload(payload: SessionTokenPayload): string {
    const ordered: Record<string, string | number> = {
        v: payload.v,
        sid: payload.sid,
        iat: payload.iat,
        exp: payload.exp,
    };
    if (payload.sub !== undefined) ordered.sub = payload.sub;
    return JSON.stringify(ordered);
}

export function signSessionToken(secret: string, payload: SessionTokenPayload): string {
    const payloadPart = Buffer.from(serializeSessionPayload(payload), 'utf8').toString('base64url');
    const signingInput = `${SESSION_TOKEN_PREFIX}.${payloadPart}`;
    const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
    return `${signingInput}.${signature}`;
}

export function verifySessionToken(
    token: string,
    options: {
        secret: string;
        sandboxId: string;
        nowSeconds: number;
        skewSeconds: number;
    },
): SessionCheck {
    const parts = token.split('.');
    const prefix = parts[0];
    const payloadPart = parts[1];
    const signature = parts[2];
    if (
        parts.length !== 3 ||
        prefix === undefined ||
        payloadPart === undefined ||
        signature === undefined ||
        prefix.length === 0 ||
        payloadPart.length === 0 ||
        signature.length === 0 ||
        prefix !== SESSION_TOKEN_PREFIX
    ) {
        return UNAUTHORIZED;
    }

    const signingInput = `${prefix}.${payloadPart}`;
    const expected = createHmac('sha256', options.secret).update(signingInput).digest('base64url');
    const expectedBuf = Buffer.from(expected);
    const actualBuf = Buffer.from(signature);
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
        return UNAUTHORIZED;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as unknown;
    } catch {
        return UNAUTHORIZED;
    }
    if (!isSessionPayload(parsed)) return UNAUTHORIZED;

    if (parsed.sid !== options.sandboxId) {
        return {
            ok: false,
            closeCode: WS_CLOSE_CODE.sandboxMismatch,
            message: 'Session token is for another sandbox',
        };
    }

    const notExpired = parsed.exp + options.skewSeconds >= options.nowSeconds;
    const notFromFuture = parsed.iat - options.skewSeconds <= options.nowSeconds;
    if (!notExpired || !notFromFuture) return UNAUTHORIZED;

    return { ok: true, payload: parsed };
}

function isSessionPayload(value: unknown): value is SessionTokenPayload {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    if (!('v' in value) || !('sid' in value) || !('iat' in value) || !('exp' in value))
        return false;
    if (value.v !== HIVE_SANDBOX_PROTOCOL_VERSION) return false;
    if (typeof value.sid !== 'string' || value.sid.length === 0) return false;
    if (typeof value.iat !== 'number' || !Number.isFinite(value.iat)) return false;
    if (typeof value.exp !== 'number' || !Number.isFinite(value.exp)) return false;
    if ('sub' in value && value.sub !== undefined && typeof value.sub !== 'string') return false;
    return true;
}

/**
 * Token from `?token=` or `Authorization: Bearer`. When both are sent they must match.
 * Query `v`, when present, must be protocol version 1 (close 4400).
 */
export function readPresentedCredentials(
    url: URL,
    authorizationHeader: string | null,
): { ok: true; token: string } | SessionCheckRejected {
    const version = url.searchParams.get(AGENT_PROTOCOL_QUERY_PARAM);
    if (version !== null && version !== String(HIVE_SANDBOX_PROTOCOL_VERSION)) {
        return {
            ok: false,
            closeCode: WS_CLOSE_CODE.unsupportedVersion,
            message: 'Unsupported protocol version',
        };
    }

    const queryToken = url.searchParams.get(AGENT_TOKEN_QUERY_PARAM);
    const headerToken = readBearer(authorizationHeader);
    if (queryToken && headerToken && queryToken !== headerToken) return UNAUTHORIZED;
    const token = queryToken ?? headerToken;
    if (!token) return UNAUTHORIZED;
    return { ok: true, token };
}

function readBearer(header: string | null): string | null {
    if (header === null) return null;
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
    const token = match?.[1];
    return token === undefined || token.length === 0 ? null : token;
}
