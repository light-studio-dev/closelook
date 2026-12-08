import type { HIVE_SANDBOX_PROVIDER_ID } from './config';

export const SESSION_TOKEN_PREFIX = 'hs1' as const;

export const AUTHORIZATION_HEADER = 'Authorization' as const;
export const BEARER_SCHEME = 'Bearer' as const;

/** Activity reports from the agent. Hex HMAC-SHA256, not the service key. */
export const ACTIVITY_SIGNATURE_HEADER = 'X-Hive-Sandbox-Signature' as const;

export const AGENT_TOKEN_QUERY_PARAM = 'token' as const;
export const AGENT_PROTOCOL_QUERY_PARAM = 'v' as const;

/**
 * JSON object encoded into the token payload.
 * Keys are serialized by the manager in this order: v, sid, iat, exp, then sub if present.
 * The agent verifies the HMAC over the raw base64url payload and does not re-serialize.
 */
export interface SessionTokenPayload {
    v: 1;
    /** Sandbox id. */
    sid: string;
    /** Unix seconds. */
    iat: number;
    /** Unix seconds. */
    exp: number;
    /** Optional label from `CreateSessionInput.args.id` (short user id). Not an authorization check. */
    sub?: string;
}

/**
 * What `sandbox.start` returns to the browser and what `HiveSandboxProvider` connects with.
 * JSON-serializable. Replaces the CodeSandbox `SandboxBrowserSession` for this provider.
 */
export interface HiveSandboxSession {
    provider: typeof HIVE_SANDBOX_PROVIDER_ID;
    sandboxId: string;
    /** `ws://<id>.sbx.localhost:<gatewayPort>/_agent` by default. Token is not embedded here. */
    agentUrl: string;
    previewUrl: string;
    token: string;
    /** ISO-8601. */
    tokenExpiresAt: string;
    sessionLabel?: string;
}
