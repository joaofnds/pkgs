# @joaofnds/flume

Flume sends events between services through the Redis, Valkey or NATS JetStream
server you already run. Every handler gets its own durable copy of each event,
retries on its own schedule, and picks up where it left off after a restart. It
is a library, so there is no extra process to deploy.

Use it for background work you would give to a job queue, and for events that one
service publishes and others react to. It does not schedule work for later.

## Install

Packages are published to GitHub Packages under the `@joaofnds` scope. GitHub asks for a
token even to install a public package, so create a classic one with the `read:packages`
scope and keep it in an environment variable. Then put these lines in an `.npmrc` beside
your `package.json`.

```ini
@joaofnds:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

Install the core and the adapter for your server.

```sh
bun add @joaofnds/flume @joaofnds/flume-redis redis
bun add @joaofnds/flume @joaofnds/flume-nats @nats-io/transport-node @nats-io/jetstream
```

The core has no dependencies. Each adapter has its own guide, which covers the
server settings, permissions and durability it needs:
[Redis and Valkey](../flume-redis/README.md), [NATS](../flume-nats/README.md).

## Send and handle an event

```ts
import {
  type Event,
  type EventHandler,
  Flume,
  type HandlerContext,
} from "@joaofnds/flume";
import { redisBroker } from "@joaofnds/flume-redis";

class ChargeCard implements EventHandler {
  async handle(event: Event, { signal }: HandlerContext): Promise<void> {
    await fetch("https://payments.example/charges", {
      method: "POST",
      headers: { "idempotency-key": `${event.producer}:${event.id}` },
      body: JSON.stringify(event.payload),
      signal,
    });
  }
}

const flume = new Flume({
  namespace: "billing",
  broker: redisBroker({ url: "redis://localhost:6379" }),
});

flume.topic("order.placed");
flume.on(
  { topic: "order.placed", subscription: "charge-card" },
  new ChargeCard(),
);

await flume.start();
await flume.emit("order.placed", { orderId: "ord_123", cents: 4200 });

process.once("SIGTERM", () => void flume.stop());
```

The `namespace` is your service's name. `flume.topic()` creates the topic and makes
this service its owner. `flume.on()` creates a subscription that every instance of
the service shares, so each event goes to one of them. Another service subscribes to
the same topic with its own namespace, and it gets its own copy of every event.

A service that only publishes registers no handler and still calls `start()`. It can
emit to a topic another service owns without declaring it. Services can start in any
order. A subscription whose topic nobody owns yet logs that it waits, and runs within a
minute of the owner's first start. It gets every event sent in between, unless it is a
broadcast subscription.

Names are lowercase letters, digits and hyphens, in segments joined by dots. A topic
name has at most 128 characters, a namespace or a subscription name at most 64.

## Give a payload a type

A handler on a plain topic name gets a payload of type `unknown`. Wherever a call takes a
topic's name, it also takes a typed topic, an object with that `name` and a `parse` function.

```ts
import type { TypedTopic } from "@joaofnds/flume";

interface OrderPlaced {
  readonly orderId: string;
}

const orderPlaced: TypedTopic<OrderPlaced> = {
  name: "order.placed",
  parse: (payload) => {
    if (
      typeof payload !== "object" ||
      payload === null ||
      !("orderId" in payload) ||
      typeof payload.orderId !== "string"
    ) {
      throw new TypeError("an order.placed event has an orderId");
    }

    return { orderId: payload.orderId };
  },
};

flume.on(
  { topic: orderPlaced, subscription: "send-receipt" },
  { handle: async ({ payload }) => console.log(payload.orderId) },
);
await flume.emit(orderPlaced, { orderId: "ord_123" });
```

`parse` returns the payload or throws, as the `parse` of a [Zod](https://zod.dev) schema
does, so `{ name: "order.placed", parse: (payload) => schema.parse(payload) }` is a typed
topic too.

The handler gets what `parse` returns, and `emit` compiles only with a payload of that
type. When `parse` throws, the event is parked at once without a handler run, and you can
redrive it after you deploy a `parse` that accepts it. A `parse` that returns a promise
parks every event, so use `schema.parse` and not `schema.parseAsync`.

`parse` gets what the codec read, so a schema has to accept its own result after JSON wrote
and read it. A `Date` arrives as a string, which `z.iso.datetime().pipe(z.coerce.date())`
accepts and `z.date()` refuses. `emit` does not run `parse`, so code the compiler does not
check can still send anything.

## What you can rely on

- **Every event reaches every subscription at least once.** A handler can see the
  same event twice, for example when the acknowledgement of a finished one is lost.
  Use `event.producer` and `event.id` together as the idempotency key.
- **A failing event retries by itself**, and the events behind it keep running.
- **There is no order.** Handlers run side by side and retries come back later.
- **A resolved `emit` is stored**, as durably as the server's settings make it.
- **Nothing is lost quietly.** An event that leaves a topic before its subscription
  confirmed it is counted and reported as a gap. Removing data from the server by
  other means voids that count.
- **An outage never ends the process.** Flume reconnects for as long as it takes.
  `emit` refuses at once while the connection is down, unless you let it
  [wait out the outage](#an-emit-can-wait-out-an-outage).

A [broadcast subscription](docs/options.md#broadcast-gives-every-instance-every-event)
trades some of this away. An instance misses the events sent while it is not running. One
that crashes loses the events it had not finished, and nothing reports them. An event that
would be parked is dropped and reported.

## A handler that fails runs again

A handler that throws, or passes its deadline, runs again after 1 second, then 2, then
4, up to the lease, each time with random jitter. After the fifth attempt the event is
parked, which stores it apart from the topic until you
[list it or hand it back](docs/operating.md#parked-events-wait-for-you). Throw
`PermanentFailure` to park it at once. An event is also parked when its topic's `parse`
refuses it, when its topic would remove it before the next attempt, and when Flume cannot
read it.

`signal` aborts at the handler's deadline and when `stop()` runs out of time, both with a
`DeadlineExceededError` as its reason, and when the subscription ends, with a
`SubscriptionEndedError`. A handler that ignores it keeps its slot until it returns.

An attempt is a delivery by the server. One that is lost with its connection counts,
so an event can be parked after fewer runs than its maximum.

## An emit that fails says whether the event was stored

| Error | Stored? | What to do |
| --- | --- | --- |
| `PublishRefusedError` | no | Retry later. The server is away, full or busy, or too many emits are waiting. |
| `PublishRejectedError` | no | Fix the cause. The topic is missing or retired, the event is over 60 KiB, or the credentials lack permission. |
| `PublishUnknownError` | maybe | Retry with the same id, and expect a duplicate. |

Each carries a `reason`, the `topic`, and the `eventId` with its `producer`. The
[meaning of each reason](docs/operating.md#why-an-emit-failed) says what to do. Anything else `emit` throws is a mistake in the
call, such as a name or an id that is not allowed, a payload that JSON cannot hold, or an
emit before `start()` or after `stop()`, and nothing was sent.

```ts
import { isPublishFailure } from "@joaofnds/flume";

try {
  await flume.emit("order.placed", { orderId: "ord_124" }, { id: "ord_124" });
} catch (error) {
  if (!isPublishFailure(error)) throw error;

  console.error(error.name, error.reason, error.topic, error.eventId);
}
```

`emit` resolves with the event's id, which Flume makes unless you pass one. Pass your own
when you may emit the same event again. It has 1 to 128 ASCII letters, digits and symbols,
and no spaces. If an event must never be lost, write it to a table in the transaction that
caused it, and emit it from there with the row's id. A row that holds the payload as your
codec wrote it goes out with `emitEncoded(topic, bytes, { id })`.

Up to 1,024 emits or 2 MiB can be sent and unanswered at once. Later ones wait for room
until their deadline. Nothing limits how many wait, so await your emits when a producer
can outpace the server.

## An emit can wait out an outage

Set `outageBufferMs`, and an event the server cannot store right now stays in memory.
Flume sends it again until it is stored or that time is up.

```ts
const buffered = new Flume({
  namespace: "billing",
  broker: redisBroker({ url: "redis://localhost:6379" }),
  outageBufferMs: 60_000,
});
```

`emit` still resolves only once the event is stored, so code that awaits it waits as long.
To answer a request without that wait, handle the failure and do not await.

```ts
const orderId = "ord_125";

buffered
  .emit("order.placed", { orderId }, { id: orderId })
  .catch((error: unknown) => console.error("emit failed", orderId, error));
```

- **It keeps some events, not all of them.** An instance holds up to 10,000 events or
  16 MiB. Once it is full, a new emit fails at once and those already held stay.
- **A process that crashes or is killed loses what it held.** An event that must never be
  lost still belongs in a table first.
- **An event can be stored more than once.** Each attempt that reached the server and got no
  answer can leave a copy, all with the same id.

`stop()` waits for the held events too, and for emits the server has not answered yet. One
second before its deadline it gives up on those that are left, and their emits fail. One
that is being sent at that moment fails when that attempt does. If `start()` had not
finished, `stop()` gives up on them at once.

## Starting and stopping

`start()` resolves once every subscription is running, waiting or ended, and rejects at
its deadline, 30 seconds unless `deadlineMs` says otherwise. A subscription waits when its
topic has no owner yet, or when the server is out of memory for a broadcast position. It
ends alone when what the server holds for it was retired, deleted or cannot be read. After
any other failure `start()` rejects and undoes what it began. The error is a
`TopologyWriteRefusedError` when the server refuses to create a topic or a subscription, a
`TopologyReadRefusedError` when it refuses to say what was declared, and a
`SubscriptionEndedError` when a subscription fails as it begins to read. Read
[`status()`](docs/operating.md#what-to-watch) to see which are running.

`stop()` takes no new events and waits for the running handlers. One second before its
deadline it aborts those that are left and hands their events to other instances. An
instance runs once, so build another to start again.

## Read next

- [Options and their defaults](docs/options.md)
- [Changing settings, parked events and what to watch](docs/operating.md)
- [Testing, and replacing the codec, probe or clock](docs/testing.md)
- [Why Flume is built this way](https://github.com/joaofnds/pkgs/blob/main/packages/flume/PRD.md)

## License

Apache-2.0. See [LICENSE](LICENSE).
