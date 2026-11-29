export type CloudflareGet = (path: string) => Promise<any>;
export function cloudflareClient(token: string, dependencies?: { fetch?: typeof fetch; base?: string; onRequest?: (request: string[]) => void }): CloudflareGet;
export function listAll(get: CloudflareGet, path: string): Promise<any[]>;
export function resolveZone(get: CloudflareGet, hostname: string, selection?: { account?: string; zoneId?: string }): Promise<{ id: string; name: string; account: { id: string } }>;
export function validHostname(value: unknown): boolean;
export function validId(value: unknown): boolean;
export function validIdp(value: unknown): boolean;
