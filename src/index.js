import { createHash, randomUUID } from "node:crypto";

/**
 * @typedef {{ state: "started" } | { state: "running" } | { state: "different" } | { state: "done", value: string }} Begin
 * @typedef {object} Store
 * @property {(key: string, fingerprint: string, token: string, lockMs: number) => Promise<Begin>} begin Must be one atomic step.
 * @property {(key: string, token: string, lockMs: number) => Promise<boolean>} extend
 * @property {(key: string, token: string, value: string, keepMs: number) => Promise<boolean>} finish
 * @property {(key: string, token: string) => Promise<boolean>} release
 * @typedef {{ store: Store, lockMs?: number, keepMs?: number }} Options
 */
/** Sends one command with ioredis or node-redis. @param {any} client @param {(string | number)[]} args @returns {Promise<any>} */
const command = (client, args) => (typeof client.call === "function" ? client.call(...args.map(String)) : client.sendCommand(args.map(String)));

export class IdempotencyError extends Error {
  /** @param {"running" | "different" | "lost"} code @param {string} message */
  constructor(code, message) { super(message); this.name = "IdempotencyError"; this.code = code; /** The HTTP status that fits. */ this.status = code === "different" ? 422 : 409; }
}

/** For tests and for apps with one process. @returns {Store} */
export function memoryStore() {
  /** @type {Map<string, { fingerprint: string, token: string, value?: string, until: number }>} */ const all = new Map();
  let sweep = 0;
  const own = (/** @type {string} */ k, /** @type {string} */ t) => { const e = all.get(k); return e && e.token === t && e.value === undefined && e.until > Date.now() ? e : undefined; };
  return {
    async begin(key, fingerprint, token, lockMs) {
      const now = Date.now();
      if (now > sweep) { for (const [k, e] of all) if (e.until <= now) all.delete(k); sweep = now + 60000; }
      const e = all.get(key);
      if (e && e.until > now) return e.fingerprint !== fingerprint ? { state: "different" } : e.value === undefined ? { state: "running" } : { state: "done", value: e.value };
      all.set(key, { fingerprint, token, until: now + lockMs });
      return { state: "started" };
    },
    async extend(key, token, lockMs) { const e = own(key, token); if (e) e.until = Date.now() + lockMs; return !!e; },
    async finish(key, token, value, keepMs) { const e = own(key, token); if (e) { e.value = value; e.until = Date.now() + keepMs; } return !!e; },
    async release(key, token) { return own(key, token) ? all.delete(key) : false; },
  };
}

const BEGIN = `local f=redis.call('HGET',KEYS[1],'f')
if f then if f~=ARGV[1] then return {'different'} end local v=redis.call('HGET',KEYS[1],'v') if v then return {'done',v} end return {'running'} end
redis.call('HSET',KEYS[1],'f',ARGV[1],'t',ARGV[2]) redis.call('PEXPIRE',KEYS[1],ARGV[3]) return {'started'}`;
const OWN = "if redis.call('HGET',KEYS[1],'t')~=ARGV[1] or redis.call('HEXISTS',KEYS[1],'v')==1 then return 0 end ";

/** For apps with several processes. @param {any} client A connected ioredis or node-redis client. @param {{ prefix?: string }} [options] @returns {Store} */
export function redisStore(client, { prefix = "idem:" } = {}) {
  const run = (/** @type {string} */ script, /** @type {string} */ key, /** @type {(string | number)[]} */ ...args) => command(client, ["EVAL", script, 1, prefix + key, ...args]);
  return {
    async begin(key, fingerprint, token, lockMs) { const [state, value] = (await run(BEGIN, key, fingerprint, token, lockMs)).map(String); return /** @type {Begin} */ (state === "done" ? { state, value } : { state }); },
    extend: async (key, token, lockMs) => Number(await run(`${OWN}redis.call('PEXPIRE',KEYS[1],ARGV[2]) return 1`, key, token, lockMs)) === 1,
    finish: async (key, token, value, keepMs) => Number(await run(`${OWN}redis.call('HSET',KEYS[1],'v',ARGV[2]) redis.call('PEXPIRE',KEYS[1],ARGV[3]) return 1`, key, token, value, keepMs)) === 1,
    release: async (key, token) => Number(await run(`${OWN}redis.call('DEL',KEYS[1]) return 1`, key, token)) === 1,
  };
}

/** A short text that is the same for the same data, whatever the order of the fields. @param {unknown} data */
export function fingerprint(data) {
  const sorted = JSON.stringify(data, (_, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
  return createHash("sha256").update(sorted ?? "").digest("base64url");
}

/** @param {Options} options */
export function createIdempotency({ store, lockMs = 30000, keepMs = 86400000 }) {
  /** @param {string} key @param {string} print */
  async function start(key, print) {
    const token = randomUUID(), b = await store.begin(key, print, token, lockMs);
    if (b.state === "different") throw new IdempotencyError("different", "This key was already used with other data");
    if (b.state === "running") throw new IdempotencyError("running", "The first request with this key is still running");
    if (b.state === "done") return { done: true, value: b.value };
    // Work that takes long keeps its lock. If the process dies, the lock ends by itself.
    const timer = setInterval(() => { store.extend(key, token, lockMs).catch(() => {}); }, Math.max(10, lockMs / 3)); timer.unref();
    return { done: false, value: "", pause: () => clearInterval(timer), finish: (/** @type {string} */ v) => { clearInterval(timer); return store.finish(key, token, v, keepMs); }, release: () => { clearInterval(timer); return store.release(key, token); } };
  }
  return {
    /**
     * Runs `work` once for each key. A repeat gets the first result.
     * If `work` throws, the key is free again, so throw only when nothing happened that must not happen twice.
     * @template T @param {string} key @param {unknown} data What was asked for. Other data with the same key is refused.
     * @param {() => Promise<T> | T} work @returns {Promise<{ value: T, repeated: boolean }>} The value must survive JSON.
     */
    async run(key, data, work) {
      const s = await start(key, fingerprint(data));
      if (s.done) return { value: JSON.parse(s.value).v, repeated: true };
      let value;
      try { value = await work(); } catch (e) { await s.release?.().catch(() => {}); throw e; }
      if (!(await s.finish?.(JSON.stringify({ v: value })))) throw new IdempotencyError("lost", "The work is done, but its lock ended before the result was saved");
      return { value, repeated: false };
    },
    /**
     * Express middleware. Put it after the body parser and after sign-in.
     * @param {{ scope: (req: any) => string, header?: string, required?: boolean, methods?: string[] }} options `scope` keeps users apart, for example (req) => req.user.id.
     */
    middleware({ scope, header = "idempotency-key", required = false, methods = ["POST", "PATCH"] }) {
      if (typeof scope !== "function") throw new TypeError("scope is needed, or one user could read the answer of another");
      return async (/** @type {any} */ req, /** @type {any} */ res, /** @type {(e?: unknown) => void} */ next) => {
        const reply = (/** @type {number} */ status, /** @type {string} */ error) => { res.statusCode = status; res.setHeader("Content-Type", "application/json"); if (status === 409) res.setHeader("Retry-After", "1"); res.end(JSON.stringify({ error })); };
        /** @type {Awaited<ReturnType<typeof start>>} */ let s;
        try {
          if (!methods.includes(req.method)) return next();
          const id = req.headers[header.toLowerCase()];
          if (id === undefined && !required) return next();
          if (typeof id !== "string" || !/^[\x21-\x7e]{8,255}$/.test(id)) return reply(400, `The ${header} header needs 8 to 255 characters without spaces`);
          s = await start(createHash("sha256").update(JSON.stringify([String(scope(req)), id])).digest("base64url"), fingerprint([req.method, req.originalUrl ?? req.url, req.body]));
        } catch (e) { return e instanceof IdempotencyError ? reply(e.status, e.message) : next(e); }
        if (s.done) {
          const old = JSON.parse(s.value);
          res.statusCode = old.status; for (const [k, v] of Object.entries(old.headers)) res.setHeader(k, v);
          res.setHeader("Idempotent-Replayed", "true");
          return res.end(Buffer.from(old.body, "base64"));
        }
        /** @type {Buffer[]} */ const parts = [], write = res.write, end = res.end;
        const keep = (/** @type {any} */ c, /** @type {any} */ enc) => { if (c != null && typeof c !== "function") parts.push(typeof c === "string" ? Buffer.from(c, typeof enc === "string" ? /** @type {BufferEncoding} */ (enc) : "utf8") : Buffer.from(c)); };
        res.write = function (/** @type {any[]} */ ...a) { keep(a[0], a[1]); return write.apply(res, a); };
        let ended = false;
        res.end = function (/** @type {any[]} */ ...a) {
          if (ended) return res; ended = true; keep(a[0], a[1]);
          /** @type {Record<string, unknown>} */ const headers = {};
          for (const h of ["content-type", "location", "etag", "content-language"]) { const v = res.getHeader(h); if (v !== undefined) headers[h] = v; }
          const failed = res.statusCode >= 500 || res.statusCode === 429; // these may be tried again
          // Saved first, so that a quick repeat finds the answer. If saving fails, the lock stays until it ends.
          (failed ? s.release?.() : s.finish?.(JSON.stringify({ status: res.statusCode, headers, body: Buffer.concat(parts).toString("base64") })))?.catch(() => {}).then(() => end.apply(res, a));
          return res;
        };
        res.on("close", () => { if (!ended) s.pause?.(); });
        next();
      };
    },
  };
}
