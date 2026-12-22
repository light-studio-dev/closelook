/**
 * The address under which the site in a sandbox is shown. `{id}` in the template is the
 * sandbox and `{port}` the port of the site. This is the only place that builds or reads one.
 */
export interface PreviewAddress {
    build: (sandboxId: string, port: number) => string;
    /** The port in an address. Null when it is another address, or one without a port. */
    port: (url: string) => number | null;
}

export function previewAddress(template: string): PreviewAddress {
    const base = template.replace(/\/+$/, '');
    if (!base.includes('{id}')) {
        throw new Error(`The preview address must contain {id}: ${template}`);
    }
    const pattern = base
        .replace(/[.*+?^$()|[\]\\]/g, '\\$&')
        .replaceAll('{id}', '[^./:-]+')
        .replace('{port}', '(\\d+)');
    const expression = new RegExp(`^${pattern}(?=[/?#]|$)`);
    return {
        build: (sandboxId, port) =>
            base.replaceAll('{id}', sandboxId).replaceAll('{port}', String(port)),
        port: (url) => {
            const port = expression.exec(url)?.[1];
            return port === undefined ? null : Number(port);
        },
    };
}
