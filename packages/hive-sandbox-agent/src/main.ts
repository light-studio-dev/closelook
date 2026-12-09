import { loadConfigFromEnv } from './config';
import { startAgent } from './server';

const loaded = loadConfigFromEnv();

if (!loaded.ok) {
    console.log(`hive-sandbox-agent: ${loaded.reason}; idling`);
    await new Promise<void>(() => {
        /* The container stays up so docker exec can reach /workspace. */
    });
} else {
    const running = await startAgent({ config: loaded.config });
    console.log(
        `hive-sandbox-agent: listening on ${running.host}:${String(running.port)} (preview and /_agent)`,
    );

    let stopping = false;
    const shutdown = (code: number): void => {
        if (stopping) return;
        stopping = true;
        void running.stop().then(() => {
            process.exit(code);
        });
    };
    process.on('SIGTERM', () => {
        shutdown(0);
    });
    process.on('SIGINT', () => {
        shutdown(0);
    });
}
