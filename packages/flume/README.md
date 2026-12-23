# @joaofnds/flume

Flume sends events between services through the Redis, Valkey or NATS JetStream
server you already run. Every handler gets its own durable copy of each event,
retries on its own schedule, and picks up where it left off after a restart. It
is a library, so there is no extra process to deploy.

Use it for background work you would give to a job queue, and for events that one
service publishes and others react to. It does not schedule work for later.

## Install

Packages are published to GitHub Packages under the `@joaofnds` scope. Install the
core and the adapter for your server.

```sh
bun add @joaofnds/flume @joaofnds/flume-redis redis
bun add @joaofnds/flume @joaofnds/flume-nats @nats-io/transport-node @nats-io/jetstream
```

The core has no dependencies. Each adapter has its own guide, which covers the
server settings, permissions and durability it needs:
[Redis and Valkey](../flume-redis/README.md), [NATS](../flume-nats/README.md).

## Send and handle an event

```ts
import { Event, EventHandler, Flume, HandlerContext } from "@joaofnds/flume";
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
emit to a topic another service owns without declaring it. A subscription whose topic
nobody owns yet waits, and starts within a minute of the owner's first start.

Names are lowercase letters, digits and hyphens, in segments joined by dots. A topic
name has at most 128 characters, a namespace or a subscription name at most 64.

## What you can rely on

- **Every event reaches every subscription at least once.** A handler can see the
  same event twice, for example when the acknowledgement of a finished one is lost.
  Use `event.producer` and `event.id` together as the idempotency key.
- **A handler never blocks another.** A failing one retries by itself.
- **There is no order.** Handlers run side by side and retries come back later.
- **A resolved `emit` is stored**, as durably as the server's settings make it.
- **Nothing is lost quietly.** An event that leaves a topic before its subscription
  confirmed it is counted and reported as a gap.
- **An outage never ends the process.** Flume reconnects for as long as it takes,
  and `emit` refuses at once while the connection is down.

Removing data from the server by other means voids those counts.

## Options

`new Flume()` takes these besides `namespace` and `broker`.

| Option | Default | Range | What it sets |
| --- | --- | --- | --- |
| `publishDeadlineMs` | 5 s | 100 ms to 10 s | how long `emit` waits for its outcome |
| `stopDeadlineMs` | 30 s | 1 ms or more | how long `stop()` may take |
| `codec`, `probe`, `clock`, `random` | built in | | see [Replacing a part](#replacing-a-part) |

Register every topic and subscription before `start()`, since both calls throw after it.
A topic takes its options as the second argument of `topic()`.

| Option | Default | Range | What it sets |
| --- | --- | --- | --- |
| `retention` | until acknowledged, at most 7 days | 1 minute to 365 days | when events are removed |
| `deduplicationWindowMs` | 2 minutes | 1 s to 1 day, at most the topic's age | how long an event id is remembered, on a broker built with `deduplication: true` |

A subscription takes its options as the third argument of `on()`.

| Option | Default | Range | What it sets |
| --- | --- | --- | --- |
| `slots` | 4 | 1 or more | handlers running at once in each instance |
| `retry.maxAttempts` | 5 | 1 to 20 | deliveries before the event is parked |
| `handlerDeadlineMs` | 5 minutes | 1 ms to 1 hour | how long one run may take |
| `leaseMs` | 30 s | 5 s to 5 minutes | how soon a crashed instance's events go to another |
| `parkingAgeMs` | 14 days | 1 hour to 365 days | how long a parked event is kept |
| `delivery` | competing | competing, broadcast | whether instances share events or each see all |
| `from` | `"new"` | `"new"`, `"retained"` | where a new subscription starts |

```ts
import { DeliveryMode, Retention } from "@joaofnds/flume";

const DAY_MS = 24 * 60 * 60 * 1000;

flume.topic("price.changed", {
  retention: Retention.window({ maxAgeMs: 3 * DAY_MS, maxEntries: 1_000_000 }),
});
flume.on(
  { topic: "price.changed", subscription: "refresh-cache" },
  { handle: async () => {} },
  { delivery: DeliveryMode.Broadcast, slots: 1 },
);
```

`Retention.untilAcknowledged` removes an event once every subscription has it, or at
the age. `Retention.window` keeps every event for the whole age, so a subscription
added later can start from what is still there with `from: "retained"`. With
`maxEntries`, and `maxBytes` on NATS, a full topic refuses new events and never drops
old ones.

## When a handler fails

A handler that throws, or passes its deadline, runs again after 1 second, then 2, then
4, up to the lease, each time with random jitter. After the last attempt the event is
parked, which stores it apart from the topic until you act on it. Throw
`PermanentFailure` to park it at once. An event its topic would remove before the next
attempt is parked too.

`signal` aborts at the handler's deadline, when the subscription ends, and when `stop()`
runs out of time. A handler that ignores it keeps its slot until it returns.

An attempt is a delivery by the server. One that is lost with its connection counts,
so an event can be parked after fewer runs than `maxAttempts`.

```ts
const target = { topic: "order.placed", subscription: "charge-card" };

for (const message of await flume.parked(target, { limit: 100 })) {
  if (message.kind === "undecodable") console.log(message.error);
  else console.log(message.cause, message.deliveryCount, message.eventId?.value);
}

const { moved, skipped } = await flume.redrive(target, { limit: 100 });
console.log(moved, skipped.length);
```

`redrive` hands parked events back to the subscription that parked them, with their
original ids. One call looks at up to `limit` messages and leaves parked any it cannot
read. To move the ones behind those, pass the last skipped `position` as `after`.
`parked` takes the last `position` you saw as `after` to read the next page. Both need
a started instance.

Broadcast events are never parked. After the last attempt they are dropped and
reported.

## When an emit fails

`emit` rejects with one of three errors. Each carries a `reason` and the `eventId`.

| Error | Stored? | What to do |
| --- | --- | --- |
| `PublishRefusedError` | no | Retry later. The server is away, full or busy, or too many emits are waiting. |
| `PublishRejectedError` | no | Fix the cause. The topic is missing or retired, the event is over 60 KiB, or the credentials lack permission. |
| `PublishUnknownError` | maybe | Retry with the same id, and expect a duplicate. |

```ts
import { isPublishFailure } from "@joaofnds/flume";

try {
  await flume.emit("order.placed", { orderId: "ord_124" }, { id: "ord_124" });
} catch (error) {
  if (!isPublishFailure(error)) throw error;

  console.error(error.name, error.reason, error.eventId.value);
}
```

Pass your own `id`, 1 to 128 printable ASCII characters, when you may emit the same
event again. If an event must never be lost, write it to a table in the transaction
that caused it, and emit it from there with the row's id.

Up to 1,024 emits or 2 MiB can be sent and unanswered at once. Later ones wait for room
until their deadline. Nothing limits how many wait, so await your emits when a producer
can outpace the server. A payload type is never checked, so validate it in the handler.

## Changing what is already declared

The first `start()` that names a topic or a subscription writes its settings to a
record on the server. From then on that record decides, so every instance applies the
same values during a rolling deploy. A difference with your code is reported as drift
and changes nothing.

```ts
const deploy = new Flume({
  namespace: "billing",
  broker: redisBroker({ url: "redis://localhost:6379" }),
});

deploy.topic("order.placed");
deploy.on(target, new ChargeCard(), { retry: { maxAttempts: 8 } });

await deploy.declare({ reconcile: true });
await deploy.retire([{ topic: "order.placed", subscription: "send-receipt" }]);
await deploy.stop();
```

- `declare()` creates what is missing and starts nothing.
- `declare({ reconcile: true })` writes your settings over the recorded ones. Running
  instances apply them within a minute. A topic's strategy and a subscription's
  delivery mode never change, so use a new name for those.
- `declare({ recreate: [target] })` creates again, empty, something that was deleted
  from the server by other means. Until then its subscription ends as `lost`.
- `retire([target])` ends a subscription your code no longer registers and deletes its
  position. Leave `subscription` out to retire a topic you own, once each of its
  subscriptions is retired. A `subscription` that is undefined is refused, and so is a
  name that was never declared. A subscription nobody retires holds events until their
  age.

All of them run on an instance that has not started. To keep creation rights out of
your services, run `declare()` from a deploy step and start them with
`flume.start({ declare: "verify" })`, which creates nothing.

## Starting and stopping

`start()` resolves once every subscription is running or waiting for its topic, and
rejects at its deadline, 30 seconds unless `deadlineMs` says otherwise. A subscription
whose topic or position was retired or deleted ends alone and leaves the others
working. After any other failure to set one up, `start()` rejects and undoes what it
began.

`stop()` takes no new events and waits for the running handlers. One second before its
deadline it aborts those that are left and hands their events to other instances. An
instance runs once, so build another to start again.

## What to watch

`flume.status()` answers from memory with `connected`, the state and drop count of each
subscription, its unread and parked counts, its gaps, and any drift. `on()` returns the
health of one subscription, whose `terminal` promise resolves with the reason it ended.

The default probe writes one JSON line per event to the console.

| Level | Events | Response |
| --- | --- | --- |
| `error` | `publish_failed`, `parked`, `dropped`, `park_failed`, `gap`, `parked_expired`, `subscription_ended`, `topology_drift`, `topology_reread_failed`, `read_failed`, `sweep_failed` | Act now. |
| `warn` | `failed`, `ack_failed`, `hand_back_failed`, `lease_extension_failed` | Flume is handling it. An `error` follows if it cannot. |
| `info` | `published`, `handled` | None. |

A worker whose only job is handling events should report itself unready while
`connected` is false. A web service should not.

## Replacing a part

Each part is an interface you can implement and pass to `new Flume()`.

- `Codec` turns a payload into bytes and back. The default is JSON.
- `Probe` hears every event in the table above. To keep the default events and send
  them to your own logger, pass `new LoggingProbe(logger)` with a `ProbeLogger`.
- `Clock` and `Random` give time, timers, jitter and ids.

An error thrown by a probe never reaches your events.

## Testing

`@joaofnds/flume/testing` runs a whole instance in memory, with no server and no real
time.

```ts
import assert from "node:assert/strict";
import {
  FakeClock,
  FakeProbe,
  FakeRandom,
  FakeServer,
  RecordingHandler,
} from "@joaofnds/flume/testing";

const server = new FakeServer();
const handler = new RecordingHandler();
const testing = new Flume({
  namespace: "test",
  broker: server.connect,
  clock: new FakeClock(),
  random: new FakeRandom(),
  probe: new FakeProbe(),
});

testing.topic("order.placed");
testing.on(target, handler);
await testing.start();

await testing.emit("order.placed", { cents: 4200 });
await server.broker(testing.instanceId).idle();

assert.deepEqual(handler.payloads(), [{ cents: 4200 }]);
```

`FakeClock` moves only when a test calls `advance`, so a retry or a deadline is a call
away.

Instances that share a `FakeServer` share one `FakeRandom` too, because it hands out
their ids. `handler.fail()` makes a handler throw until `handler.succeed()`. Each of
these fakes has a `reset()`, which makes it as new for the next test.

## License

Apache-2.0. See [LICENSE](LICENSE).
