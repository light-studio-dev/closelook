/** Runs a limited number of jobs at once. The others wait in the order they came. */
export class JobLimit {
    private running = 0;
    private readonly waiting: (() => void)[] = [];

    constructor(private readonly max: number) {}

    async run<T>(job: () => Promise<T>): Promise<T> {
        if (this.running < this.max) this.running += 1;
        else {
            await new Promise<void>((resolve) => {
                this.waiting.push(resolve);
            });
        }
        try {
            return await job();
        } finally {
            // A waiting job takes over the place, so the count stays the same.
            const next = this.waiting.shift();
            if (next === undefined) this.running -= 1;
            else next();
        }
    }

    /** Forgets the waiting jobs, so that none starts while the agent shuts down. */
    clear(): void {
        this.waiting.length = 0;
    }
}
