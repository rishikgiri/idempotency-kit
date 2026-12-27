/** For tests and for apps with one process. @returns {Store} */
export function memoryStore(): Store;
/** For apps with several processes. @param {any} client A connected ioredis or node-redis client. @param {{ prefix?: string }} [options] @returns {Store} */
export function redisStore(client: any, { prefix }?: {
    prefix?: string;
}): Store;
/** A short text that is the same for the same data, whatever the order of the fields. @param {unknown} data */
export function fingerprint(data: unknown): string;
/** @param {Options} options */
export function createIdempotency({ store, lockMs, keepMs }: Options): {
    /**
     * Runs `work` once for each key. A repeat gets the first result.
     * If `work` throws, the key is free again, so throw only when nothing happened that must not happen twice.
     * @template T @param {string} key @param {unknown} data What was asked for. Other data with the same key is refused.
     * @param {() => Promise<T> | T} work @returns {Promise<{ value: T, repeated: boolean }>} The value must survive JSON.
     */
    run<T>(key: string, data: unknown, work: () => Promise<T> | T): Promise<{
        value: T;
        repeated: boolean;
    }>;
    /**
     * Express middleware. Put it after the body parser and after sign-in.
     * @param {{ scope: (req: any) => string, header?: string, required?: boolean, methods?: string[] }} options `scope` keeps users apart, for example (req) => req.user.id.
     */
    middleware({ scope, header, required, methods }: {
        scope: (req: any) => string;
        header?: string;
        required?: boolean;
        methods?: string[];
    }): (/** @type {any} */ req: any, /** @type {any} */ res: any, /** @type {(e?: unknown) => void} */ next: (e?: unknown) => void) => Promise<any>;
};
export class IdempotencyError extends Error {
    /** @param {"running" | "different" | "lost"} code @param {string} message */
    constructor(code: "running" | "different" | "lost", message: string);
    code: "running" | "different" | "lost";
    status: number;
}
export type Begin = {
    state: "started";
} | {
    state: "running";
} | {
    state: "different";
} | {
    state: "done";
    value: string;
};
export type Store = {
    /**
     * Must be one atomic step.
     */
    begin: (key: string, fingerprint: string, token: string, lockMs: number) => Promise<Begin>;
    extend: (key: string, token: string, lockMs: number) => Promise<boolean>;
    finish: (key: string, token: string, value: string, keepMs: number) => Promise<boolean>;
    release: (key: string, token: string) => Promise<boolean>;
};
export type Options = {
    store: Store;
    lockMs?: number;
    keepMs?: number;
};
