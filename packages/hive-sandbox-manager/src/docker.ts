import { messageOf } from './errors';

/** The part of a container's description that the manager uses. Names are Docker's. */
export interface ContainerSpec {
    Image: string;
    Env: string[];
    Labels: Record<string, string>;
    ExposedPorts: Record<string, object>;
    HostConfig: {
        NanoCpus: number;
        Memory: number;
        MemorySwap: number;
        SecurityOpt: string[];
        Init: boolean;
        NetworkMode: string;
        Mounts: { Type: 'bind'; Source: string; Target: string }[];
        PortBindings: Record<string, { HostIp: string; HostPort: string }[]>;
        StorageOpt?: { size: string };
    };
}

export interface ContainerInfo {
    running: boolean;
    exitCode: number;
    imageId: string;
    labels: Record<string, string>;
    /** In the network of the sandboxes. Null while the container does not run. */
    address: string | null;
    /** Written outside the mounts. Only when asked for, because Docker has to count it. */
    writtenBytes?: number;
}

export interface Docker {
    /** Null when the image is not on this computer. */
    imageId(name: string): Promise<string | null>;
    /** Names of all running containers. */
    running(): Promise<Set<string>>;
    /** Null when there is no such container. */
    inspect(name: string, options?: { size?: boolean }): Promise<ContainerInfo | null>;
    create(name: string, spec: ContainerSpec): Promise<void>;
    start(name: string): Promise<void>;
    /** Fine when it is already stopped or gone. */
    stop(name: string): Promise<void>;
    /** Fine when it is already gone. */
    remove(name: string): Promise<void>;
}

export class DockerError extends Error {
    constructor(
        /** Null when Docker did not answer at all. */
        readonly status: number | null,
        message: string,
    ) {
        super(message);
        this.name = 'DockerError';
    }
}

/** How long a container may take to end before Docker kills it. */
const STOP_SECONDS = 5;

interface InspectAnswer {
    Image: string;
    State: { Running: boolean; ExitCode: number };
    Config: { Labels: Record<string, string> | null };
    NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
    SizeRw?: number;
}

/** Docker Engine API over the socket of the daemon. */
export class DockerClient implements Docker {
    constructor(private readonly socket: string) {}

    async imageId(name: string): Promise<string | null> {
        const response = await this.request('GET', `/images/${name}/json`, [404]);
        if (response.status === 404) return null;
        return ((await response.json()) as { Id: string }).Id;
    }

    async running(): Promise<Set<string>> {
        const response = await this.request('GET', '/containers/json');
        const containers = (await response.json()) as { Names: string[] }[];
        return new Set(containers.flatMap(({ Names }) => Names.map((name) => name.slice(1))));
    }

    async inspect(name: string, options: { size?: boolean } = {}): Promise<ContainerInfo | null> {
        const query = options.size ? '?size=true' : '';
        const response = await this.request('GET', `/containers/${name}/json${query}`, [404]);
        if (response.status === 404) return null;
        const answer = (await response.json()) as InspectAnswer;
        const networks = Object.values(answer.NetworkSettings.Networks);
        return {
            running: answer.State.Running,
            exitCode: answer.State.ExitCode,
            imageId: answer.Image,
            labels: answer.Config.Labels ?? {},
            address: networks.find((network) => network.IPAddress !== '')?.IPAddress ?? null,
            ...(answer.SizeRw === undefined ? {} : { writtenBytes: answer.SizeRw }),
        };
    }

    async create(name: string, spec: ContainerSpec): Promise<void> {
        await this.request('POST', `/containers/create?name=${name}`, [], spec);
    }

    async start(name: string): Promise<void> {
        await this.request('POST', `/containers/${name}/start`, [304]);
    }

    async stop(name: string): Promise<void> {
        await this.request(
            'POST',
            `/containers/${name}/stop?t=${String(STOP_SECONDS)}`,
            [304, 404],
        );
    }

    async remove(name: string): Promise<void> {
        await this.request('DELETE', `/containers/${name}?force=true`, [404]);
    }

    private async request(
        method: string,
        path: string,
        alsoFine: number[] = [],
        body?: object,
    ): Promise<Response> {
        let response: Response;
        try {
            response = await fetch(`http://docker${path}`, {
                unix: this.socket,
                method,
                signal: AbortSignal.timeout(60_000),
                ...(body === undefined
                    ? {}
                    : {
                          headers: { 'content-type': 'application/json' },
                          body: JSON.stringify(body),
                      }),
            });
        } catch (error) {
            throw new DockerError(null, `Docker did not answer: ${messageOf(error)}`);
        }
        if (response.ok || alsoFine.includes(response.status)) return response;
        const text = await response.text();
        let message = text;
        try {
            message = (JSON.parse(text) as { message?: string }).message ?? text;
        } catch {
            // Not JSON: the text itself says what is wrong.
        }
        throw new DockerError(response.status, message);
    }
}
