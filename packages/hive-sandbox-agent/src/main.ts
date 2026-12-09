import { dlopen, FFIType } from 'bun:ffi';

import { loadConfigFromEnv } from './config';
import { startAgent } from './server';

const loaded = loadConfigFromEnv();
lockDownProcess();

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

/** Children must not read the session secret out of `/proc/<agent>/environ`. */
function lockDownProcess(): void {
    delete process.env.SANDBOX_SESSION_SECRET;
    try {
        const libc = dlopen('libc.so.6', {
            prctl: {
                args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
                returns: FFIType.i32,
            },
        });
        // PR_SET_DUMPABLE = 4. Dumpable 0 hides environ from other processes.
        libc.symbols.prctl(4, 0n, 0n, 0n, 0n);
    } catch {
        /* Not a Linux process. The env var is already gone. */
    }
}
