/**
 * Starts and stops hive-sandbox on this computer: `bun sandbox:up` and
 * `bun sandbox:down`. The settings are the SANDBOX_* lines of
 * apps/web/client/.env, which the editor reads too.
 * It only ever touches containers whose names start with `hive-sandbox-`.
 */
import { $ } from 'bun';
import path from 'node:path';

import { HIVE_SANDBOX_DEFAULTS as DEFAULTS } from '@onlook/hive-sandbox-contract';

import { messageOf } from '../src/errors';
import { checkSettings, portProblem } from '../src/local';

const root = path.resolve(import.meta.dir, '../../..');
const docker = path.join(root, 'docker');
const composeFile = path.join(docker, 'hive-sandbox', 'compose.yaml');
const MANAGER = DEFAULTS.managerContainerName;

async function up(): Promise<void> {
    const settings = checkSettings(process.env);
    const version = await $`docker version --format {{.Server.Version}}`.nothrow().quiet();
    if (version.exitCode !== 0)
        throw new Error('Docker does not answer. Start Docker Desktop first.');

    for (const [setting, port] of [
        ['SANDBOX_MANAGER_PORT', settings.port],
        ['SANDBOX_GATEWAY_PORT', settings.gatewayPort],
    ] as const) {
        const names =
            await $`docker ps --filter publish=${String(port)} --format {{.Names}}`.text();
        const problem = await portProblem(port, setting, names.split('\n').filter(Boolean));
        if (problem !== null) throw new Error(problem);
    }

    console.log('Building the images. The first time this takes a few minutes ...');
    for (const name of ['agent', 'manager']) {
        await $`bun run bundle`.cwd(path.join(root, 'packages', `hive-sandbox-${name}`)).quiet();
    }
    await $`docker build -t ${DEFAULTS.image} ${path.join(docker, 'hive-sandbox')}`.quiet();
    await $`docker compose -f ${composeFile} up -d --build`.quiet();

    const address = `http://127.0.0.1:${String(settings.port)}`;
    for (let tries = 0; ; tries += 1) {
        const healthy = await fetch(`${address}/v1/health`).then(
            (response) => response.ok,
            () => false,
        );
        if (healthy) break;
        if (tries > 100) {
            const logs = await $`docker logs --tail 20 ${MANAGER}`.nothrow().quiet();
            throw new Error(`The manager did not start:\n${logs.stderr.toString()}`);
        }
        await Bun.sleep(200);
    }
    console.log(`hive-sandbox is running.
  Manager:  ${address}
  Project:  ${settings.projectDir ?? ''}
  Logs:     docker logs -f ${MANAGER}
  Stop:     bun sandbox:down`);
}

async function down(): Promise<void> {
    // The manager first, or it could start a sandbox again.
    const manager = await running(`^/${MANAGER}$`);
    const sandboxes = await running(`^/${DEFAULTS.containerPrefix}sbx`);
    for (const names of [manager, sandboxes]) {
        if (names.length > 0) await $`docker stop ${names}`.quiet();
    }
    const stopped = [...manager, ...sandboxes];
    console.log(stopped.length === 0 ? 'Nothing was running.' : `Stopped: ${stopped.join(', ')}`);
}

async function running(name: string): Promise<string[]> {
    const names = await $`docker ps --filter name=${name} --format {{.Names}}`.text();
    return names.split('\n').filter(Boolean);
}

const command = process.argv[2];
try {
    if (command === 'up') await up();
    else if (command === 'down') await down();
    else throw new Error('Use: bun sandbox:up or bun sandbox:down');
} catch (error) {
    const output = error instanceof $.ShellError ? error.stderr.toString().trim() : '';
    console.error(`\n${output === '' ? messageOf(error) : output}`);
    process.exit(1);
}
