/** The session secret stays in the agent process. Children must not inherit it. */
const SESSION_SECRET = 'SANDBOX_SESSION_SECRET';

/**
 * Copy `source` for a child process and drop `SANDBOX_SESSION_SECRET`.
 * `extra` is applied after the copy and cannot put the secret back.
 */
export function scrubEnv(
    source: NodeJS.ProcessEnv,
    extra?: Record<string, string | undefined>,
): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(source)) {
        if (value === undefined || key === SESSION_SECRET) continue;
        env[key] = value;
    }
    if (extra !== undefined) {
        for (const [key, value] of Object.entries(extra)) {
            if (key === SESSION_SECRET) continue;
            if (value === undefined) delete env[key];
            else env[key] = value;
        }
    }
    delete env[SESSION_SECRET];
    return env;
}
