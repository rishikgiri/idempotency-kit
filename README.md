# @rkgiri/idempotency-kit

Stops double payments and double orders when a request arrives twice.

```sh
npm install @rkgiri/idempotency-kit
```

Needs Node.js 22.12 or newer. Has TypeScript types and works with `import` and `require`.

## What it does

- Runs the work once for each key, also with many servers
- A repeat gets the first answer, with the same status and body
- Refuses the same key with other data
- Long work keeps its lock, and a crash frees it
- Express middleware, or use it around any function

## Use it

```js
import { createIdempotency, memoryStore } from "@rkgiri/idempotency-kit";

const idempotency = createIdempotency({ store: memoryStore() });
const order = { cart: 42, amount: 1999 };

const first = await idempotency.run("order-42", order, async () => ({ paid: true }));
const again = await idempotency.run("order-42", order, async () => ({ paid: true }));
console.log(first.repeated, again.repeated); // false true
```

With Express and Redis:

```js
const idempotency = createIdempotency({ store: redisStore(new Redis()) });

app.use(express.json());
app.use(signIn);
app.use(idempotency.middleware({ scope: (req) => req.user.id }));
```

The caller sends an `Idempotency-Key` header with a new random value for each order, and the same value when it tries again.

## Good to know

- Works with `ioredis` and `redis` (node-redis). You pass in a client that is already connected.
- If the process dies in the middle of the work, the lock ends after `lockMs` and a repeat runs the work again. Pass the same key on to your payment provider too, so that it can't charge twice.
- Answers with status 500 and higher, and 429, aren't kept. Cookies aren't replayed.

## License

MIT, by [Rishikesh Giri](https://rishikeshkumar.com)
