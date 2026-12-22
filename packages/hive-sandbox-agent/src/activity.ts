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
    fetchImpl?: typeof fetch;
    now?: () => Date;
}

/**
 * Tells the manager how many agent sockets are open.
 * Failures are logged and ignored: the manager may not be running yet (T6).
 * Periodic reports run only while at least one socket is open, so a zero
 * count does not keep moving `lastActivityAt` and block idle sleep.
 */
export class ActivityReporter {
    private connections = 0;
    private timer: ReturnType<typeof setInterval> | null = null;
    private lastErrorLog = 0;

    constructor(private readonly options: ActivityReporterOptions) {}

    note(activeConnections: number): void {
        this.connections = activeConnections;
        void this.send(activeConnections);
        if (activeConnections > 0 && this.timer === null) {
            const intervalMs = Math.max(1, this.options.intervalSeconds) * 1000;
            this.timer = setInterval(() => {
                if (this.connections > 0) void this.send(this.connections);
            }, intervalMs);
            return;
        }
        if (activeConnections === 0 && this.timer !== null) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    stop(): void {
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
    }

    private async send(activeConnections: number): Promise<void> {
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
            });
            if (!response.ok) this.logFailure(`HTTP ${String(response.status)}`);
        } catch (error) {
            const message = error instanceof Error ? error.message : 'unknown error';
            this.logFailure(message);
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
