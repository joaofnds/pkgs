# @joaofnds/flume

Durable, at-least-once event dispatch and processing over a pluggable broker.

The surface is an event emitter — `emit(topic, payload)` / `on(topic, name, handler)` —
but everything behind it is real infrastructure: events are persisted, delivered
at-least-once, retried per-handler, dead-lettered when retries run out, and survive
process restarts and multiple machines.

```ts
const flume = new Flume({ namespace: "billing", broker, codec, clock, probe });

flume.on("order.placed", "charge-card", chargeCard);
flume.on("order.placed", "send-receipt", sendReceipt);

await flume.start();
await flume.emit("order.placed", new JsonRecord([["orderId", "ord_123"], ["cents", 4200]]));
```

`charge-card` and `send-receipt` each get their own durable cursor. If `charge-card`
throws, it retries on its own schedule; `send-receipt` is untouched.

## Why

Flume is bee's per-handler durable processing model, lifted off BullMQ and put behind
a broker port. The motivation is concrete: BullMQ moves jobs between states with
**server-side Lua scripts**, and Redis runs Lua on its single command thread, blocking
the whole server for the script's duration. Under load that serializes every other
client; on managed Redis, `EVAL` is often throttled, priced per-command, or constrained
in cluster mode. That bottleneck has forced a provider switch in production.

The Redis Streams adapter publishes, reads, acknowledges and reclaims messages
with plain Redis commands. It requires no Lua scripting permission.
For the workload, configuration and historical BullMQ comparison, see the
[benchmark report](../flume-bench/REPORT.md).

The broker is a port: the core never imports it, so other backends can implement the
same interface without touching the core.

## Install

Published to GitHub Packages under the `@joaofnds` scope.

```
bun add @joaofnds/flume
```

The core has zero runtime dependencies. For Redis Streams, add the adapter and
its Redis driver.

```sh
bun add @joaofnds/flume-redis redis@6.3.1
```

For NATS JetStream, add the adapter and its two peer packages.

```sh
bun add @joaofnds/flume-nats @nats-io/transport-node@3.4.0 @nats-io/jetstream@3.4.0
```

## Entry points

| Import | Contents |
| --- | --- |
| `@joaofnds/flume` | core — `Flume`, `Dispatcher`, `Worker`, domain types, `JsonCodec`, `SystemClock`, `LoggingProbe` |
| `@joaofnds/flume/testing` | `FakeBroker`, `FakeClock`, `FakeProbe`, `RecordingHandler` for unit tests with no broker |
| [`@joaofnds/flume-redis`](../flume-redis) | `RedisStreamsBroker` and its options/errors — a separate package |
| [`@joaofnds/flume-nats`](../flume-nats) | `NatsStreamsBroker` over NATS JetStream — a separate package |

The split is physical: the core never imports an adapter, so a core-only consumer
installs no broker client. Each adapter and its integration tests live in their own
package; both are verified against the shared [`@joaofnds/flume-tck`](../flume-tck) broker
contract suite, and [`@joaofnds/flume-bench`](../flume-bench) compares them head-to-head.

## Quick start

```ts
import { Flume, JsonCodec, JsonRecord, SystemClock, LoggingProbe } from "@joaofnds/flume";
import { RedisStreamsBroker } from "@joaofnds/flume-redis";

const broker = new RedisStreamsBroker({ redis: { url: "redis://localhost:6379" } });
await broker.connect();

const flume = new Flume({
  namespace: "billing",
  broker,
  codec: new JsonCodec(),
  clock: new SystemClock(),
  probe: new LoggingProbe(),
});

flume.on("order.placed", "charge-card", {
  async handle(event) {
    await chargeCard(event.payload);
  },
});

await flume.start();
await flume.emit("order.placed", new JsonRecord([["orderId", "ord_123"], ["cents", 4200]]));

// on shutdown
try {
  await flume.stop();
} finally {
  await broker.close();
}
```

Connect the broker before starting a worker. The host owns the connection and can keep publishing after stopping its worker.

Each worker can start once. A successful start commits all subscription bindings before native readers can pull. A failed binding rolls back the subscriptions already prepared. A reader that fails after commit reports an operational failure through its subscription observation. Calling `stop()` during startup closes admission and waits for any late handle to be disposed. Concurrent stop callers share one result. Every cleanup runs even if another throws. A failed subscription cleanup contributes its identity and cause to `WorkerStopFailedError.errors`. A failure detaching the broker observer contributes its original error. A cleanup that never finishes keeps shutdown pending.

`stop()` closes admission and releases the worker's broker resources. A handler already executing can outlive it. If a handler uses an application-owned database or client, let those invocations finish before disposing of that dependency. Create a new worker for a new run.

`flume.on()` and `worker.register()` return a subscription observation. Read `state.status` for its current condition or await `terminal` for its final outcome. A subscription can be registered, starting, running, stalled, draining, stopped, or terminal. Call `flume.status()` or `worker.status()` for a snapshot of the broker and every registered subscription. A stall can recover on the existing connection. An isolated terminal subscription leaves healthy siblings running.

```ts
const receipts = flume.on("order.placed", "send-receipt", sendReceipt);
await flume.start();

const outcome = await receipts.terminal;
if (outcome.status === "terminal") {
  console.error("Receipt subscription ended", outcome.scope, outcome.reason, outcome.cause);
}
```

`flume.ended` and `worker.ended` resolve on intentional shutdown or a failure that ends the worker. After startup commits, a subscription-local failure defaults to isolation. A binding refusal during startup rolls back the whole run. To stop a running worker on a local failure, return `"stop"` from the optional synchronous `onConsumerEnded(failure)` policy. A connection failure ends every dependent subscription. The worker outcome includes the affected subscriptions, the original failure, and any errors collected during cleanup. The subscription state changes even when a handler is still busy. On a requested stop, `ended` reports `stopped` and cleanup errors reach the callers of `stop()`. A producer can observe the connection directly through `broker.lifetime`.

## Concepts

**Event handler.** Anything with `handle(event): Promise<void>`. The handler is the
durable unit. `event.payload` is your decoded value. `event.id` is an opaque key
for the producer and its event ID. `event.deliveryCount` is the broker's attempt
count. `event.dispatchedAt` is the producer's timestamp.
Validate decoded payloads in the handler before using them as application data.

```ts
import { Event, EventHandler } from "@joaofnds/flume";

class ChargeCard implements EventHandler<{ orderId: string; cents: number }> {
  async handle(event: Event<{ orderId: string; cents: number }>) {
    await this.payments.charge(event.payload.orderId, event.payload.cents);
  }
}
```

**Per-handler durability.** Each `on(topic, name, …)` is an independent subscription
with its own consumer group and cursor. A failing handler retries without blocking its
siblings on the same topic. Names are scoped by the `Flume` namespace, so the same
handler name in two services never collides.

**Publishing and retrying.** An ordinary `emit(topic, payload)` creates an event
ID. If the producer may retry the same event after a failed publish response,
store and reuse the ID under the same producer namespace. A transport failure
reports a `PublishOutcomeError` with an `outcome` and the original `cause`.
A `refused` send stopped before submission. A `rejected` send received a
definitive broker rejection. An `unknown` send may already be stored. The
error carries the logical event ID once assigned, including generated IDs.

```ts
await flume.emit("order.placed", new JsonRecord([["orderId", order.id]]), {
  id: outboxEntry.id,
});
```

Two producer namespaces may use the same ID independently. A producer is
responsible for assigning distinct IDs to distinct events. A delivery or a
replayed copy of the frame retains its logical ID. The broker may deliver it
more than once.

**Retry and dead-letter.** A `RetryPolicy` caps attempts (default 5). A handler that
throws is nacked and redelivered; once `deliveryCount` exceeds `maxAttempts`, the
message is written to the subscription's parking address and acked. Broadcast
parking is scoped to the specific instance. The parked record contains the
logical event ID and original live frame.

```ts
import { RetryPolicy } from "@joaofnds/flume";

flume.on("order.placed", "charge-card", handler, {
  retry: new RetryPolicy({ maxAttempts: 3 }),
});
```

**Delivery mode.** `Competing` (default) load-balances a subscription across instances —
one of them handles each event. `Broadcast` gives every instance its own group, so all
of them see every event.

```ts
import { DeliveryMode } from "@joaofnds/flume";

flume.on("config.changed", "reload-cache", handler, {
  delivery: DeliveryMode.Broadcast,
});
```

**Start position.** `startFrom: "new"` (default) reads only events dispatched after the
subscription is created; `"beginning"` replays the whole stream.

## Configuration

Pluggable seams, all injected into `Flume`:

- **`Codec`** controls serialization. By default `JsonCodec` accepts JSON scalars,
  arrays, and `JsonRecord` objects. It checks collection sizes before visiting
  their entries, writes to a bounded byte sink, and rejects cycles, nesting
  beyond 64 containers, and values that need user-defined serialization.
  Handlers receive ordinary decoded JSON objects. Applications with independently
  bounded plain objects can opt into `new JsonCodec({ allowPlainObjects: true })`.
  In that mode the JavaScript engine can allocate memory to enumerate keys
  before the byte bound takes effect. A trusted codec can implement
  `encodeInto(value, destination)` for binary formats. `emitEncoded(topic, bytes)`
  checks the size and copies bytes a caller already encoded. The receiving codec
  must understand those bytes.
- **`admission`** limits the core dispatcher's in-flight frame staging. Defaults
  are 64 operations and 2 MiB. Facades sharing a Redis or JetStream broker
  share its transport budget. Use the adapter’s `transport.publish` options to
  set its count, byte and deadline limits. A per-facade allowance can further
  restrict staging. Each active dispatch reserves one slot and an
  allowance for its payload capacity and frame overhead until publish settles.
  At capacity, a publish rejects
  with `PublishAdmissionError` before encoding. Encoded payloads are limited to
  60 KiB, live frames to 64 KiB, and parking frames to 80 KiB.
- **`Clock`** — `SystemClock` in production, `FakeClock` in tests. `dispatchedAt` is
  stamped from the clock, never global time.
- **`Probe`** reports dispatch, processing, handler failure, acknowledgement
  failure and parking. Optional `consumerEnded` reports the affected subscription and its reason. Optional `policyFailed` reports a problem applying the host policy. Delivery callbacks receive frozen subscription and message
  metadata, including the broker ID and delivery count. Failure callbacks receive
  the error name and message. Flume calls the probe after the broker operation
  and contains both thrown errors and rejected callbacks. `LoggingProbe` writes a
  structured JSON line per event. Supply a `ProbeLogger` to send those records
  to your logging system. `FakeProbe` records callbacks in tests.

Broker-specific options (Redis connection, reclaim, broadcast, reaper, dead-letter
redrive) are documented in [`@joaofnds/flume-redis`](../flume-redis).

The v2 binary envelope and generation-scoped broker addresses are a clean
cutover. Use a fresh generation for this wire format.

### Log levels

`ProbeLogger` has three levels, chosen by the operator response each demands:

- **info** — expected progress. No operator response.
- **warn** — a fault flume is working around on its own (a cause), whose impact reaches
  an error-level symptom event elsewhere in the log. Look when convenient.
- **error** — a member reporting impact (a symptom), or a cause with no error-level
  symptom path. Act now.

Operators should alert on `error` and treat `warn` as a look-when-convenient signal, not
as a page.

## Producer / consumer split

`Flume` bundles a producer and a consumer for convenience. To run them as separate
tiers — an API that only emits, a worker pool that only processes — use `Dispatcher`
(publish only) and `Worker` (consume + publish for dead-letter) directly. Both take
plain dependencies, so there is no DI framework in the way.

## Testing

Use `@joaofnds/flume/testing` to drive handlers with no Redis:

```ts
import { FakeBroker, FakeClock, FakeProbe } from "@joaofnds/flume/testing";

const broker = new FakeBroker();
const flume = new Flume({
  namespace: "test",
  broker,
  codec: new JsonCodec(),
  clock: new FakeClock(),
  probe: new FakeProbe(),
});
```

`FakeBroker` exposes two distinct drivers — `deliverFresh` (forces delivery count 1) and
`redeliver` (forces count > 1) — because delivery count is authoritative only on the
reclaim path. A fresh delivery is always attempt 1; the count is real only when a redelivery
supplies it. The fake matches what the Redis adapter can actually honor. `RecordingHandler`
is a ready-made `EventHandler` that captures the events it receives.

## License

Apache-2.0. See [LICENSE](LICENSE).
