import assert from "node:assert/strict"; import { randomUUID } from "node:crypto"; import { after, test } from "node:test"; import { setTimeout as wait } from "node:timers/promises"; import express from "express"; import { Redis } from "ioredis"; import { createClient } from "redis";
import { createIdempotency, fingerprint, memoryStore, redisStore } from "../src/index.js";
const url = process.env.TEST_REDIS, closers = []; after(async () => { for (const c of closers) await c(); });
const stores = [["memory", async () => memoryStore()], ...(url ? [["ioredis", async () => { const c = new Redis(url); closers.push(() => c.quit()); return redisStore(c, { prefix: randomUUID() }); }], ["node-redis", async () => { const c = await createClient({ url }).connect(); closers.push(() => c.close()); return redisStore(c, { prefix: randomUUID() }); }]] : [])];
for (const [name, make] of stores) {
  test(`${name}: work runs once`, async () => {
    const idem = createIdempotency({ store: await make(), lockMs: 150 }); let n = 0; const pay = () => idem.run("k", { a: 1, b: 2 }, async () => { n++; await wait(400); return { id: n, none: undefined }; });
    const l = await Promise.allSettled(Array.from({ length: 20 }, pay)); assert.equal(n, 1); assert.equal(l.filter((x) => x.status === "fulfilled").length, 1); assert.equal(/** @type {any} */ (l.find((x) => x.status === "rejected")).reason.code, "running");
    assert.deepEqual(await pay(), { value: { id: 1 }, repeated: true }); assert.equal(n, 1); await assert.rejects(idem.run("k", { a: 2 }, () => 1), { code: "different", status: 422 }); assert.equal((await idem.run("k", { b: 2, a: 1 }, () => 1)).repeated, true);
    assert.deepEqual(await idem.run("nothing", 1, () => undefined), { value: undefined, repeated: false }); assert.equal((await idem.run("nothing", 1, () => 5)).value, undefined);
  });
  test(`${name}: errors free the key, and only the owner may finish`, async () => {
    const store = await make(), idem = createIdempotency({ store }); await assert.rejects(idem.run("e", 1, () => { throw new Error("card refused"); }), /card refused/); assert.equal((await idem.run("e", 1, () => "ok")).value, "ok");
    await store.begin("o", "f", "one", 40); await wait(70); assert.equal((await store.begin("o", "f", "two", 5000)).state, "started"); assert.equal(await store.finish("o", "one", "x", 1000), false); assert.equal(await store.release("o", "one"), false); assert.equal(await store.finish("o", "two", "y", 1000), true); assert.deepEqual(await store.begin("o", "f", "3", 1000), { state: "done", value: "y" });
  });
  test(`${name}: express`, async () => {
    const idem = createIdempotency({ store: await make() }), app = express(); let n = 0; app.use(express.json()); app.use(idem.middleware({ scope: (q) => q.headers["x-user"] ?? "" }));
    app.post("/pay", async (q, r) => { n++; await wait(60); if (q.body.fail) return r.status(503).json({ n }); r.status(201).location("/p/1").json({ n, é: "ü" }); }); app.post("/raw", (q, r) => { r.write("a"); r.end("b"); });
    const s = app.listen(0); await new Promise((r) => s.once("listening", r)); closers.push(() => s.close()); const post = async (body, h = {}, p = "/pay") => { const r = await fetch(`http://localhost:${s.address().port}${p}`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "key-12345", "x-user": "ana", ...h }, body: JSON.stringify(body) }); return [r.status, await r.text(), r.headers]; };
    const both = await Promise.all([post({ a: 1 }), post({ a: 1 })]); assert.deepEqual(both.map((x) => x[0]).sort(), [201, 409]); const again = await post({ a: 1 }); assert.equal(n, 1); assert.equal(again[0], 201); assert.equal(again[1], '{"n":1,"é":"ü"}'); assert.equal(again[2].get("location"), "/p/1"); assert.equal(again[2].get("idempotent-replayed"), "true");
    assert.equal((await post({ a: 2 }))[0], 422); assert.equal((await post({ a: 1 }, { "x-user": "bo" }))[1], '{"n":2,"é":"ü"}'); assert.equal((await post({ a: 1 }, { "idempotency-key": "x" }))[0], 400);
    const f = { "idempotency-key": "fails-1234" }; assert.equal((await post({ fail: 1 }, f))[1], '{"n":3}'); assert.equal((await post({ fail: 1 }, f))[1], '{"n":4}'); const raw = { "idempotency-key": "raw-12345" }; assert.equal((await post({}, raw, "/raw"))[1], "ab"); assert.equal((await post({}, raw, "/raw"))[1], "ab");
  });
}
test("scope is needed, and nested data counts", () => { assert.throws(() => createIdempotency({ store: memoryStore() }).middleware(/** @type {any} */ ({})), /scope/); assert.notEqual(fingerprint({ a: { b: 1 } }), fingerprint({ a: { b: 2 } })); });
