import { createHash, timingSafeEqual } from 'node:crypto';

import type { CreateSandboxRequest, HealthResponse } from '@onlook/hive-sandbox-contract';
import { activitySignature } from '@onlook/hive-sandbox-agent/activity';
import {
    ACTIVITY_SIGNATURE_HEADER,
    HIVE_SANDBOX_PROTOCOL_VERSION,
    isSandboxId,
    MANAGER_API_PREFIX,
    MANAGER_ERROR_CODE,
    MANAGER_ERROR_REASON as REASON,
} from '@onlook/hive-sandbox-contract';

import type { ManagerConfig } from './config';
import type { SandboxManager } from './manager';
import { DockerError } from './docker';
import { badRequest, ManagerError, messageOf, unauthorized, unavailable } from './errors';

const MAX_BODY_BYTES = 64 * 1024;
const MAX_TEXT = 500;

export function startServer(
    manager: SandboxManager,
    config: ManagerConfig,
    /** Inside the container. The host publishes the port on 127.0.0.1 only. */
    hostname = '0.0.0.0',
): Bun.Server<undefined> {
    return Bun.serve({
        hostname,
        port: config.port,
        maxRequestBodySize: MAX_BODY_BYTES,
        // Off. A start can take longer than the 10 s after which Bun gives up by default.
        idleTimeout: 0,
        fetch: async (req) => {
            try {
                return await route(req, manager, config);
            } catch (error) {
                return errorResponse(error);
            }
        },
    });
}

async function route(
    req: Request,
    manager: SandboxManager,
    config: ManagerConfig,
): Promise<Response> {
    const { pathname } = new URL(req.url);
    const { method } = req;
    if (method === 'GET' && pathname === `${MANAGER_API_PREFIX}/health`) {
        const health: HealthResponse = { ok: true, protocolVersion: HIVE_SANDBOX_PROTOCOL_VERSION };
        return Response.json(health);
    }
    const [collection, id, action, ...rest] = pathname
        .slice(MANAGER_API_PREFIX.length + 1)
        .split('/');
    const known = pathname.startsWith(`${MANAGER_API_PREFIX}/`) && collection === 'sandboxes';
    const target = `${method} ${known && rest.length === 0 ? (action ?? '') : 'unknown'}`;

    if (known && id !== undefined && target === 'POST activity') {
        return Response.json(await report(req, checkedId(id), manager, config));
    }
    requireServiceKey(req, config.serviceKey);
    if (!known) throw noSuchPath(pathname);

    if (id === undefined) {
        if (method === 'GET') return Response.json(await manager.list());
        if (method === 'POST') {
            const request = createRequest(await readBody(req));
            return Response.json(await manager.create(request), { status: 201 });
        }
        throw noSuchPath(pathname);
    }
    if (target === 'POST ' && id === 'from-git') throw notInMvp('from-git');
    checkedId(id);
    switch (target) {
        case 'GET ':
            return Response.json(await manager.state(id));
        case 'DELETE ':
            return Response.json(await manager.remove(id));
        case 'POST start': {
            const label = text(await readBody(req), 'sessionLabel');
            return Response.json(await manager.start(id, label));
        }
        case 'POST sleep':
            return Response.json(await manager.sleep(id));
        case 'POST fork':
            throw notInMvp('fork');
        default:
            throw noSuchPath(pathname);
    }
}

/** The agent signs its reports. Closelook may send them with the service key instead. */
async function report(
    req: Request,
    id: string,
    manager: SandboxManager,
    config: ManagerConfig,
): Promise<object> {
    const byKey = req.headers.has('authorization');
    if (byKey) requireServiceKey(req, config.serviceKey);
    const signature = req.headers.get(ACTIVITY_SIGNATURE_HEADER);
    if (!byKey && signature === null) {
        throw unauthorized(REASON.missingCredentials, 'The report is not signed');
    }
    const { at, activeConnections } = await readBody(req);
    if (
        typeof at !== 'string' ||
        Number.isNaN(Date.parse(at)) ||
        typeof activeConnections !== 'number' ||
        !Number.isInteger(activeConnections) ||
        activeConnections < 0
    ) {
        throw badRequest(REASON.invalidBody, 'at or activeConnections is missing or wrong');
    }
    if (!byKey) {
        const expected = activitySignature(manager.secret(id), id, at, activeConnections);
        if (!sameText(signature ?? '', expected)) {
            throw unauthorized(REASON.activitySignature, 'The signature does not match');
        }
    }
    if (Math.abs(Date.now() - Date.parse(at)) > config.sessionClockSkewSeconds * 1000) {
        throw unauthorized(REASON.activitySkew, 'The report is too old or from the future');
    }
    return manager.report(id, at, activeConnections);
}

function requireServiceKey(req: Request, serviceKey: string): void {
    const header = req.headers.get('authorization');
    if (header === null) throw unauthorized(REASON.missingCredentials, 'Service key missing');
    if (!sameText(header, `Bearer ${serviceKey}`)) {
        throw unauthorized(REASON.invalidCredentials, 'Service key rejected');
    }
}

/** Takes the same time wherever the texts differ. */
function sameText(left: string, right: string): boolean {
    const digest = (value: string) => createHash('sha256').update(value).digest();
    return timingSafeEqual(digest(left), digest(right));
}

function checkedId(id: string): string {
    if (!isSandboxId(id)) throw badRequest(REASON.invalidId, 'This is not a sandbox id');
    return id;
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
    const raw = await req.text();
    if (raw.trim() === '') return {};
    let body: unknown;
    try {
        body = JSON.parse(raw);
    } catch {
        throw badRequest(REASON.invalidBody, 'The body is not JSON');
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw badRequest(REASON.invalidBody, 'The body is not a JSON object');
    }
    return body as Record<string, unknown>;
}

function createRequest(body: Record<string, unknown>): CreateSandboxRequest {
    const { tags } = body;
    if (
        tags !== undefined &&
        !(Array.isArray(tags) && tags.every((tag): tag is string => typeof tag === 'string'))
    ) {
        throw badRequest(REASON.invalidBody, 'tags must be a list of texts');
    }
    return {
        title: text(body, 'title'),
        templateId: text(body, 'templateId'),
        hostPath: text(body, 'hostPath'),
        tags,
    };
}

function text(body: Record<string, unknown>, field: string): string | undefined {
    const value = body[field];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.length > MAX_TEXT) {
        throw badRequest(
            REASON.invalidBody,
            `${field} must be a text of at most ${MAX_TEXT} signs`,
        );
    }
    return value;
}

function noSuchPath(pathname: string): ManagerError {
    return new ManagerError(MANAGER_ERROR_CODE.notFound, undefined, `Nothing at ${pathname}`);
}

function notInMvp(what: string): ManagerError {
    return new ManagerError(
        MANAGER_ERROR_CODE.notImplemented,
        REASON.notImplemented,
        `${what} is not available in the MVP`,
    );
}

function errorResponse(error: unknown): Response {
    let known: ManagerError;
    if (error instanceof ManagerError) known = error;
    else if (error instanceof DockerError)
        known = unavailable(REASON.dockerUnavailable, error.message);
    else known = new ManagerError(MANAGER_ERROR_CODE.unavailable, undefined, messageOf(error));
    if (known.status >= 503) console.error(`hive-sandbox-manager: ${known.message}`);
    const { code, message, reason } = known;
    return Response.json({ error: { code, message, reason } }, { status: known.status });
}
