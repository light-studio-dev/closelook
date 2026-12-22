import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';

import {
    HIVE_SANDBOX_DEFAULTS as DEFAULTS,
    HIVE_SANDBOX_ENV as ENV,
    isSandboxId,
} from '@onlook/hive-sandbox-contract';

import type { ManagerConfig } from './config';
import { loadConfig } from './config';

const SETTINGS_FILE = 'apps/web/client/.env';

/** The settings for a start on this computer. Throws with what to do when something is missing. */
export function checkSettings(env: Record<string, string | undefined>): ManagerConfig {
    if (!env[ENV.serviceKey]) {
        throw new Error(
            `The manager needs a key. Add a line to ${SETTINGS_FILE}, for example this new one:\n\n${ENV.serviceKey}=${randomBytes(24).toString('hex')}`,
        );
    }
    const config = loadConfig(env);
    const { projectDir } = config;
    if (projectDir === null || !path.isAbsolute(projectDir)) {
        throw new Error(
            `Add the full path of the folder with your site to ${SETTINGS_FILE}, for example:\n\n${ENV.projectDir}=C:/DITT/closelook-demo`,
        );
    }
    if (!existsSync(path.join(projectDir, 'package.json'))) {
        throw new Error(
            `There is no site in ${projectDir}: package.json is missing. For a first try copy the content of templates/demo-next there.`,
        );
    }
    return config;
}

/**
 * Null when hive-sandbox can use the port. `containers` are the names of the
 * running containers that publish it.
 */
export async function portProblem(
    port: number,
    setting: string,
    containers: string[],
): Promise<string | null> {
    const stranger = containers.find((name) => !isOurs(name));
    let user: string;
    if (stranger !== undefined) user = `the container ${stranger}`;
    else if (containers.length > 0 || (await isFree(port))) return null;
    else user = 'another program';
    return `Port ${String(port)} is used by ${user}. Stop it, or choose another port with ${setting} in ${SETTINGS_FILE}.`;
}

/** The manager and its sandboxes. A container from run.ps1 also has the prefix, but it is in the way. */
function isOurs(name: string): boolean {
    if (name === DEFAULTS.managerContainerName) return true;
    const { containerPrefix } = DEFAULTS;
    return name.startsWith(containerPrefix) && isSandboxId(name.slice(containerPrefix.length));
}

function isFree(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const server = createServer();
        server.once('error', () => {
            resolve(false);
        });
        server.listen(port, '127.0.0.1', () => {
            server.close(() => {
                resolve(true);
            });
        });
    });
}
