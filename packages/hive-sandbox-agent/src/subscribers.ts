export interface Subscription {
    socketId: string;
    send: (data: string) => Promise<void>;
}

/** One subscription per socket. A later open replaces the sender. */
export class Subscribers {
    private readonly items: Subscription[] = [];

    get empty(): boolean {
        return this.items.length === 0;
    }

    add(sub: Subscription): void {
        const index = this.items.findIndex((item) => item.socketId === sub.socketId);
        if (index >= 0) this.items.splice(index, 1, sub);
        else this.items.push(sub);
    }

    removeSocket(socketId: string): void {
        for (let index = this.items.length - 1; index >= 0; index -= 1) {
            if (this.items[index]?.socketId === socketId) this.items.splice(index, 1);
        }
    }

    async publish(data: string): Promise<void> {
        if (data === '' || this.items.length === 0) return;
        const current = [...this.items];
        await Promise.all(
            current.map(async (sub) => {
                try {
                    await sub.send(data);
                } catch {
                    this.removeSocket(sub.socketId);
                }
            }),
        );
    }
}

const NOTIFY_CHARS = 16 * 1024;

/** Split a burst so one JSON frame stays small while `send` applies backpressure. */
export async function publishChunks(subs: Subscribers, text: string): Promise<void> {
    if (text === '') return;
    for (let index = 0; index < text.length; index += NOTIFY_CHARS) {
        await subs.publish(text.slice(index, index + NOTIFY_CHARS));
    }
}
