import { loadConfig } from './config';
import { DockerClient } from './docker';
import { messageOf } from './errors';
import { SandboxManager } from './manager';
import { startServer } from './server';
import { StateStore } from './store';

const DOCKER_SOCKET = '/var/run/docker.sock';

try {
    const config = loadConfig(process.env);
    const store = await StateStore.open(config.stateDir);
    const manager = new SandboxManager({ config, store, docker: new DockerClient(DOCKER_SOCKET) });
    const server = startServer(manager, config);
    manager.startIdleTimer();
    console.log(`hive-sandbox-manager: listening on port ${String(server.port)}`);
    const shutdown = async () => {
        await server.stop();
        await manager.close();
        process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGINT', () => void shutdown());
} catch (error) {
    console.error(`hive-sandbox-manager: ${messageOf(error)}`);
    process.exit(1);
}
