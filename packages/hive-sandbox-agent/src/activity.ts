import { createHmac } from 'node:crypto';

import { ACTIVITY_SIGNATURE_HEADER, MANAGER_API_PREFIX } from '@onlook/hive-sandbox-contract';

/**
 * Hex HMAC-SHA256 over `sandboxId\nat\nactiveConnections`.
 * The separator is a newline byte, not the two characters `\` and `n`.
 * `activeConnections` is a decimal integer without leading zeros.
 */
export function activitySignature(
    secret: string,
    sandboxId: string,
    at: string,
    activeConnections: number,
): string {
    const message = `${sandboxId}\n${at}\n${String(activeConnections)}`;
    return createHmac('sha256', secret).update(message).digest('hex');
}

export interface ActivityReporterOptions {
    sandboxId: string;
    secret: string;
    managerInternalUrl: string;
    intervalSeconds: number;
    /** Pause before a report of no connections is repeated. */
    retryMs?: number;
    fetchImpl?: typeof fetch;
    now?: () => Date;
}

const RETRY_MS = 5_000;
const REPORT_TIMEOUT_MS = 10_000;

/**
 * Tells the manager how many agent sockets are open.
 * Failures are logged: the manager may not be running yet (T6).
 * Periodic reports run only while at least one socket is open, so a zero
 * count does not keep moving `lastActivityAt` and block idle sleep. A zero
 * that the manager did not accept is repeated until it does. Otherwise the
 * manager would count the last connection forever and never put the sandbox
 * to sleep.
 */
export class ActivityReporter {
    private connections = 0;
    private timer: ReturnType<typeof setInterval> | null = null;
    private retry: ReturnType<typeof setTimeout> | null = null;
    private queue: Promise<void> = Promise.resolve();
    private stopped = false;
    private lastErrorLog = 0;

    constructor(private readonly options: ActivityReporterOptions) {}

    note(activeConnections: number): void {
        this.connections = activeConnections;
        this.report(activeConnections);
        if (activeConnections > 0 && this.timer === null) {
            const intervalMs = Math.max(1, this.options.intervalSeconds) * 1000;
            this.timer = setInterval(() => {
                if (this.connections > 0) this.report(this.connections);
            }, intervalMs);
            return;
        }
        if (activeConnections === 0 && this.timer !== null) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    stop(): void {
        this.stopped = true;
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
        this.clearRetry();
    }

    private clearRetry(): void {
        if (this.retry !== null) clearTimeout(this.retry);
        this.retry = null;
    }

    /** One after another, so the manager gets the reports in order. */
    private report(activeConnections: number): void {
        this.clearRetry();
        this.queue = this.queue.then(async () => {
            const accepted = await this.send(activeConnections);
            // An earlier report may have set one while this one was waiting.
            this.clearRetry();
            if (accepted || this.stopped || activeConnections > 0 || this.connections > 0) return;
            this.retry = setTimeout(() => {
                this.report(0);
            }, this.options.retryMs ?? RETRY_MS);
        });
    }

    private async send(activeConnections: number): Promise<boolean> {
        const at = (this.options.now ?? (() => new Date()))().toISOString();
        const body = JSON.stringify({ at, activeConnections });
        const signature = activitySignature(
            this.options.secret,
            this.options.sandboxId,
            at,
            activeConnections,
        );
        const base = this.options.managerInternalUrl.replace(/\/+$/, '');
        const url = `${base}${MANAGER_API_PREFIX}/sandboxes/${this.options.sandboxId}/activity`;
        try {
            const response = await (this.options.fetchImpl ?? fetch)(url, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json; charset=utf-8',
                    [ACTIVITY_SIGNATURE_HEADER]: signature,
                },
                body,
                signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
            });
            if (!response.ok) this.logFailure(`HTTP ${String(response.status)}`);
            return response.ok;
        } catch (error) {
            const message = error instanceof Error ? error.message : 'unknown error';
            this.logFailure(message);
            return false;
        }
    }

    private logFailure(message: string): void {
        const now = Date.now();
        if (now - this.lastErrorLog < 60_000) return;
        this.lastErrorLog = now;
        console.error(`hive-sandbox-agent: activity report failed: ${message}`);
    }
}

export const disabledActivity = {
    note(_activeConnections: number): void {
        /* manager URL was not configured */
    },
    stop(): void {
        /* nothing to clear */
    },
};
