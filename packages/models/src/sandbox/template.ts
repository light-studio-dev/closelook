/** What a new project can start from. Every provider of sandboxes has its own template for it. */
export enum Templates {
    BLANK = 'BLANK',
    EMPTY_NEXTJS = 'EMPTY_NEXTJS',
}

export interface SandboxTemplate {
    id: string;
    port: number;
}
