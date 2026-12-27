# @rkgiri/idempotency-kit

[![npm version](https://img.shields.io/npm/v/@rkgiri/idempotency-kit?color=CB3837)](https://www.npmjs.com/package/@rkgiri/idempotency-kit)
[![Node.js](https://img.shields.io/node/v/@rkgiri/idempotency-kit)](https://nodejs.org)
[![License: MIT](https://img.shields.io/npm/l/@rkgiri/idempotency-kit)](https://github.com/rishikgiri/idempotency-kit/blob/main/LICENSE)

Stop double payments and double orders. When a customer clicks twice, or an app tries again after a lost connection, the work runs once and every repeat gets the first answer.

```js
import { createIdempotency, memoryStore } from "@rkgiri/idempotency-kit";

const idempotency = createIdempotency({ store: memoryStore() });
const order = { cart: 42, amount: 1999 };
const pay = async () => { console.log("charging the card"); return { paid: true }; };

const first = await idempotency.run("order-42", order, pay);
const again = await idempotency.run("order-42", order, pay);
console.log(first.repeated, again.repeated, again.value);
```

```text
charging the card
false true { paid: true }
```

The card is charged once. Use it as Express middleware or around any function, in memory or with Redis for many servers.

**On this page:** [Install](#install) · [Use it with Express](#use-it-with-express) · [What the caller does](#what-the-caller-does) · [Answers](#answers) · [With Redis](#with-redis) · [Around any function](#around-any-function) · [Options](#options) · [Good to know](#good-to-know) · [Related packages](#related-packages)

## Install

```sh
npm install @rkgiri/idempotency-kit
```

Needs Node.js 22.12 or newer. Has TypeScript types and works with `import` and `require`.

## Use it with Express

```js
import express from "express";
import { createIdempotency, memoryStore } from "@rkgiri/idempotency-kit";

const app = express();
const idempotency = createIdempotency({ store: memoryStore() }); // Redis for more than one process, see below

app.use(express.json());
app.use((req, res, next) => { req.user = { id: "ana" }; next(); }); // your sign-in
app.use(idempotency.middleware({ scope: (req) => req.user.id }));

let number = 1000;
app.post("/orders", (req, res) => {
  res.status(201).json({ order: ++number, cart: req.body.cart });
});

app.listen(process.env.PORT ?? 3000);
```

Send the same request twice:

```sh
curl -i http://localhost:3000/orders -H 'Idempotency-Key: 7f3c1a52-order' -H 'Content-Type: application/json' -d '{"cart":42}'
```

The second answer is the first one again, with the same order number:

```text
HTTP/1.1 201 Created
Idempotent-Replayed: true
{"order":1001,"cart":42}
```

The same key with another cart is refused:

```text
HTTP/1.1 422 Unprocessable Entity
{"error":"This key was already used with other data"}
```

Put the middleware after the body parser and after sign-in. `scope` keeps users apart, so nobody can read the answer of someone else by using their key.

## What the caller does

The caller makes a new random key for each order, and sends **the same key** when it tries again:

```js
const key = crypto.randomUUID(); // once for each order, not once for each attempt

const send = () => fetch("/orders", {
  method: "POST",
  headers: { "Content-Type": "application/json", "Idempotency-Key": key },
  body: JSON.stringify(order),
});
```

## Answers

| Situation | Status | |
|---|---|---|
| First request | Yours | Your code runs |
| Repeat | The same as the first | With the header `Idempotent-Replayed: true` |
| Repeat while the first one still runs | 409 | With the header `Retry-After: 1` |
| Same key, other data | 422 | |
| Key is shorter than 8 or longer than 255 characters, or has spaces | 400 | |
| No key | Yours | Runs without protection. With `required: true` it's 400 |

Answers with status 500 and higher, and 429, aren't kept, so the caller can try again.

## With Redis

As soon as you run more than one process, they need to share what they know:

```js
import { Redis } from "ioredis";
import { createIdempotency, redisStore } from "@rkgiri/idempotency-kit";

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
const idempotency = createIdempotency({ store: redisStore(redis) });

console.log(await idempotency.run("order-43", { cart: 43 }, async () => "paid"));
await redis.quit();
```

```text
{ value: 'paid', repeated: false }
```

It works with `ioredis` and `redis` (node-redis). You pass in a client that is already connected.

## Around any function

`run(key, data, work)` is made for jobs, webhooks and queues too. `data` is what was asked for, and the same key with other data is refused. An `IdempotencyError` has a `code` and a fitting HTTP `status`:

| `code` | Meaning | `status` |
|---|---|---|
| `running` | The first call with this key is still running | 409 |
| `different` | The key was used with other data | 422 |
| `lost` | The work is done, but its lock ended before the result was saved | 409 |

If `work` throws, the key is free again. So throw only when nothing happened that must not happen twice.

## Options

| `createIdempotency` | What it does | Default |
|---|---|---|
| `store` | `memoryStore()` or `redisStore(client, { prefix })` | needed |
| `lockMs` | How long a lock lasts after a crash. Running work keeps its lock | 30000 |
| `keepMs` | How long an answer is kept | 24 hours |

| `middleware` | What it does | Default |
|---|---|---|
| `scope(req)` | Returns who is asking, such as the user's ID | needed |
| `header` | Name of the header | `idempotency-key` |
| `required` | Refuses requests without a key | `false` |
| `methods` | Which methods are protected | `POST`, `PATCH` |

For another database, write a store with `begin`, `extend`, `finish` and `release`. `begin` must be one atomic step.

## Good to know

- If the process dies in the middle of the work, the lock ends after `lockMs` and a repeat runs the work again. Pass the same key on to your payment provider too, so that it can't charge twice.
- The value from `run` must survive JSON, so dates come back as text on a repeat.
- A repeat gets the status, the body and the headers `Content-Type`, `Location`, `ETag` and `Content-Language`. Cookies aren't sent again.
- `memoryStore` forgets everything when the process restarts.

## Related packages

| Package | Use it to |
|---|---|
| [@rkgiri/rate-limit-plus](https://www.npmjs.com/package/@rkgiri/rate-limit-plus) | Limit how often each user can call your API, across many servers |
| [@rkgiri/webhook-guard](https://www.npmjs.com/package/@rkgiri/webhook-guard) | Check the signature of webhooks before your code acts on them |
| [@rkgiri/audit-log-kit](https://www.npmjs.com/package/@rkgiri/audit-log-kit) | Keep an audit trail that shows if someone changed it |
| [@rkgiri/queue-watch](https://www.npmjs.com/package/@rkgiri/queue-watch) | Get an alert when BullMQ jobs fail, wait too long or have no worker |
| [@rkgiri/cache-sync](https://www.npmjs.com/package/@rkgiri/cache-sync) | Keep a fast cache in memory and clear it on all servers at once |

[See all packages](https://www.npmjs.com/~rkgiri)

## Help

Found a bug or have an idea? [Open an issue](https://github.com/rishikgiri/idempotency-kit/issues). More about this package is on [its page](https://rishikeshkumar.com/node-packages/idempotency-kit/).

## License

MIT, by [Rishikesh Giri](https://rishikeshkumar.com)
