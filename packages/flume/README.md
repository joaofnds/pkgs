# @joaofnds/flume

Flume publishes events to Redis Streams or NATS JetStream and gives each registered
subscription its own durable delivery position. Workers resume retained work after
a restart. A handler can receive the same event more than once, including when its
business effect commits and the acknowledgement reply is lost.

A confirmed publish has the durability of the configured broker. With asynchronous
Redis replication, a promoted replica can be missing a write the primary confirmed.
Applications that must recover that write retain a durable publish intent and
deduplicate effects by producer and event ID.

<!-- snippet
import { BrokerFactory, EventHandler, Flume } from "@joaofnds/flume";

declare const broker: BrokerFactory;
declare const chargeCard: EventHandler;
declare const sendReceipt: EventHandler;
-->
```ts
const flume = new Flume({ namespace: "billing", broker });

flume.topic("order.placed");
flume.on({ topic: "order.placed", subscription: "charge-card" }, chargeCard);
flume.on({ topic: "order.placed", subscription: "send-receipt" }, sendReceipt);

await flume.start();
await flume.emit("order.placed", { orderId: "ord_123", cents: 4200 });
```

`flume.topic()` declares the topic and makes this namespace its owner. A subscription
on a topic that no namespace has declared waits in `starting`, and `start()` resolves
without it. An emit to such a topic rejects with `PublishRejectedError`, cause
`not-declared`. `charge-card` and `send-receipt` each get their own durable cursor. If `charge-card`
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

[Release qualification](#release-qualification) lists the Node versions, broker
versions and settings each release is tested against.

## Entry points

| Import | Contents |
| --- | --- |
| `@joaofnds/flume/operator` | Persistent deployment journal, broadcast grant issuance and generation cutover |
| `@joaofnds/flume` | core — `Flume`, domain types, `JsonCodec`, `SystemClock`, `SystemRandom`, `LoggingProbe` |
| `@joaofnds/flume/testing` | `FakeBroker`, `FakeClock`, `FakeRandom`, `FakeProbe`, `RecordingHandler` for unit tests with no broker |
| [`@joaofnds/flume-redis`](../flume-redis) | `RedisStreamsBroker` and its options/errors — a separate package |
| [`@joaofnds/flume-nats`](../flume-nats) | `NatsStreamsBroker` over NATS JetStream — a separate package |

The split is physical: the core never imports an adapter, so a core-only consumer
installs no broker client. Each adapter and its integration tests live in their own
package; both are verified against the shared [`@joaofnds/flume-tck`](../flume-tck) broker
contract suite, and [`@joaofnds/flume-bench`](../flume-bench) compares them head-to-head.

## Quick start

Declare the workload once in a module shared by the operator and the application.

<!-- snippet module billing-topology -->
```ts
import { Topic, TopologyManifest } from "@joaofnds/flume";

export const manifest = new TopologyManifest({
  generation: "blue",
  topics: [{
    name: "order.placed",
    subscriptions: [{ namespace: "billing", name: "charge-card" }],
  }],
});
export const charge = manifest.member(new Topic("order.placed"), {
  namespace: "billing",
  name: "charge-card",
});
```

Run provisioning in a separate operator process. Create the deployment journal
once with `DeploymentJournal.create(directory, "billing")`. The second argument
names the deployment, and `DeploymentJournal.open` refuses the directory under
any other name. `create` makes the directory with access for its owner only and
refuses one that already exists. `open` also refuses a copy of the directory,
because the lock file records the directory and its own inode, and a journal
restored file by file from a backup is such a copy even at its original path.
So keep it on persistent storage and reopen it on subsequent runs, because a
journal whose volume is lost cannot be reopened from a file backup. Recovering
a deployment whose journal is lost is not qualified. The example
uses an application-owned configuration store to transfer the confirmed receipt
to the worker.

<!-- snippet
import { RedisTopologyReceipt } from "@joaofnds/flume-redis";

declare const directory: string;
declare function saveDeploymentConfiguration(configuration: { registration: RedisTopologyReceipt }): Promise<void>;
-->
```ts
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { RedisTopologyOperator } from "@joaofnds/flume-redis/operator";
import { createClient } from "redis";
import { manifest } from "./billing-topology";

const journal = DeploymentJournal.open(directory, "billing");
const admin = createClient({ url: process.env.REDIS_ADMIN_URL, RESP: 2 });
await admin.connect();
try {
  const registration = await new RedisTopologyOperator(journal, admin, manifest).provision();
  await saveDeploymentConfiguration({ registration });
} finally {
  await admin.close();
}
```

Give each application process the saved receipt and restricted runtime
credentials for its declared routes.

<!-- snippet
import { RedisTopologyReceipt } from "@joaofnds/flume-redis";

declare function loadDeploymentConfiguration(): Promise<{ registration: RedisTopologyReceipt }>;
declare function chargeCardOnce(producer: string, eventId: string, payload: unknown): Promise<void>;
-->
```ts
import { Flume } from "@joaofnds/flume";
import { RedisStreamsBroker } from "@joaofnds/flume-redis";
import { manifest, charge } from "./billing-topology";

const { registration } = await loadDeploymentConfiguration();
const broker = new RedisStreamsBroker({
  manifest,
  registration,
  redis: { url: process.env.REDIS_RUNTIME_URL },
});
await broker.connect();

const shutdown = new Promise<void>((resolve) => process.once("SIGTERM", () => resolve()));
const flume = new Flume({ namespace: "billing", broker });

flume.on(charge, {
  async handle(event) {
    await chargeCardOnce(event.producer, event.id, event.payload);
  },
});

await flume.start();
await flume.emit("order.placed", { orderId: "ord_123", cents: 4200 });

await shutdown;
try {
  await flume.stop();
} finally {
  await broker.close();
}
```

`chargeCardOnce` is the application handler. Use the producer and the event ID together as the idempotency key at the payment provider, since two producers can assign the same ID. For effects in a local database, commit the effect and its receipt in one transaction.

Connect the broker before starting a worker. The host owns the connection and can keep publishing after stopping its worker.

A worker starts at most once, and never after its first `stop()`. Any other `start()`, including a retry after a failed start, rejects with `WorkerAlreadyStartedError`, and `worker.register()` throws the same error once `start()` or `stop()` has been called. A successful start commits all subscription bindings before native readers can pull. A failed binding rolls back the subscriptions already prepared. A reader that fails after commit reports an operational failure through its subscription observation. Calling `stop()` during startup closes admission and waits for any late handle to be disposed. Concurrent stop callers share one result. Every cleanup runs even if another throws. A failed subscription cleanup contributes its identity and cause to `WorkerStopFailedError.errors`. A failure detaching the broker observer contributes its original error. A cleanup that never finishes keeps shutdown pending.

`stop()` closes admission and releases the worker's broker resources. A handler already executing can outlive it. If a handler uses an application-owned database or client, let those invocations finish before disposing of that dependency. Create a new worker for a new run.

`flume.on()` and `worker.register()` return a subscription observation. Read `state.status` for its current condition or await `terminal` for its final outcome. A subscription can be registered, starting, running, stalled, draining, stopped, or terminal. Call `flume.status()` or `worker.status()` for a snapshot of the broker and every registered subscription. `flume.status().drift` also lists each setting the last start or re-read found differing, naming the field and both values: a broker setting that differs from the declaration, and a setting the topology record holds differently from this instance's declaration, such as a topic's `maxAgeMs` or a subscription's `maxAttempts` during a rolling deploy. The probe's `topologyDrift` reports each one when the start or a re-read first finds it. A running instance re-reads the record every 60 seconds. A re-read that cannot read an entry reports `topologyRereadFailed`, logged at error, with the entry it was about and the broker's error, keeps that entry's drift as last read, and still reads the others. A refusal for permission ends the subscriptions that entry covers as terminal with reason `refused`, and the others keep running. The first declaration's record entry stays as written, and drift never stops a start. A start that finds a record entry for a topic stream or a competing position whose stream or position is gone treats it as deleted outside flume. It leaves that resource deleted, ends each affected subscription as terminal with reason `lost` and a `TopologyLostError`, and starts the rest. A subscription whose position the start would create ends the same way when its topic's stream is gone, whichever instance declared the topic. An emit to a lost topic rejects with `PublishRejectedError` and reason `lost`. A record entry is active or retired, and a retired entry is a tombstone. A start that finds a subscription's entry retired, or the entry of its topic, ends that subscription as terminal with reason `retired` and creates none of its resources, and starts the rest. Any service can write the record, so a start checks each entry it reads. An entry holding a value no declaration could produce, such as an age under 1 minute or more than 20 attempts, ends its subscriptions as terminal with reason `invalid-record`, and an entry of a record version this release cannot read ends them with reason `unsupported-record-version`. A topic's entry ends every subscription on the topic, and a subscription's entry ends that subscription. The start never overwrites such an entry, and starts the rest. A running subscription whose stream or position goes missing reads those two entries again before it ends, and reports `stalled` while it reads, for at most 30 seconds. It ends with reason `retired` when either entry is retired, and with reason `lost` and a `TopologyLostError` when neither is, or when the read fails or runs out of time. A broadcast position belongs to one instance and is created again on every start, so it is never lost. A read the broker answers with an error that neither ends the subscription nor drops its connection, such as a server still loading its dataset, stalls the subscription and reports `readFailed`, logged at error, with the subscription and the broker's error, and the subscription reads again after its reconnect delay. A stop whose end of a waiting read the broker refuses reports `readFailed` the same way. A stall can recover on the existing connection. An isolated terminal subscription leaves healthy siblings running.

A subscription registered with `flume.on(topic, name, handler, { from: "retained" })` starts at the oldest message its topic still holds, where one registered without it starts at the messages published after its first declaration. The start point applies only at that first declaration, and only on a topic whose record entry holds the window strategy. The strategy is read from the record and never from this instance's declaration, since an `untilAcknowledged` topic keeps nothing a new subscription could read. On any other topic the start rejects with `InvalidDeclarationError` naming `from` and creates no position for the subscription. A retained subscription that waits in `starting` for its topic's owner and then finds another strategy ends as terminal with reason `refused` and that error, and the subscriptions waiting beside it start as usual. A position recreated later starts at new messages.

A deploy step changes recorded settings with `await flume.declare({ reconcile: true })` on an instance that has not started. It connects, writes the declared settings of each topic this namespace owns and of each subscription it registered into their record entries, keeps each entry's owner and first-declared time, declares any of them that has no entry yet, and closes. Each write is a compare-and-set on the entry, so a write that another writer changed first is read again and retried. A topic another namespace owns is left as it is, and each setting its entry holds differently is reported as drift. A change of a topic's strategy is refused with `TopologyMismatchError` naming `strategy`, and a change of a subscription's delivery with one naming `delivery`, before any entry is written, because a topic that needs another strategy is a new topic and competing and broadcast positions are different broker resources. A reconcile also changes the settings the broker itself enforces, where the broker can change them in place, such as a JetStream consumer's `ack_wait`. A running instance reads its record entries and broker resources again every 60 seconds, applies the settings it finds, and replaces its `status().drift` with what still differs, so a reconcile reaches it within one period and without a restart. A shorter lease takes effect on the broker before that, so an instance that holds deliveries at that moment can see each of them run again on another instance once. `await flume.declare()` without options writes the entries and creates the resources a start would, without starting a subscription. When a topic or subscription cannot be brought to its declared state, because its resource was deleted outside flume (`lost`), its entry is retired (`retired`), its topic has no entry (`not-declared`), or its entry cannot be read (`invalid-record`, `unsupported-record-version`), every form of `declare()` still declares every other target and then rejects with `DeclarationIncompleteError`, whose `targets` name each one with its reason. Drift does not fail the call. `await flume.declare({ recreate: [{ topic, subscription }] })` does the same, and creates each named subscription's competing position that was deleted outside flume again, empty, so the next start runs that subscription instead of ending it as lost. A named subscription whose entry is retired gets its entry written active again by compare-and-set, with the recreate's server time as its first-declared time, and its missing positions created empty. When another writer changes that entry first and it stays retired, the recreate creates nothing for it and names it as `retired`. A named position that is present keeps what it holds. A target that names only a topic, `{ topic }`, creates the topic's stream that was deleted outside flume again, empty, and writes a retired topic's entry active again the same way. Only the namespace that owns the topic may name it, and its recorded strategy must be the one this instance declares, so a topic owned by another namespace is refused with `InvalidDeclarationError` naming `recreate`, and a differing strategy with `TopologyMismatchError` naming `strategy`, both before anything is declared. A topic's subscriptions lose their positions with its stream, and a subscription target does not create its topic's stream, so each namespace names its own subscriptions beside the topic or in a later recreate. Each name must be a subscription the instance registered or a topic it declared, and a recreate runs apart from a reconcile. Both are refused otherwise with `InvalidDeclarationError` naming `recreate`, before anything is declared. A deploy step retires a subscription its code no longer registers with `await flume.retire([{ topic, subscription }])`, from the subscription's namespace on an instance that has not started. It connects, writes each named subscription's record entry as retired by compare-and-set, keeping its settings, owner and first-declared time, then deletes its competing position, and closes. The tombstone comes first, so a running instance that loses the position reads the entry as retired and ends the subscription with reason `retired`, and an instance of an earlier version that starts later and still registers it ends it the same way instead of creating it again. A missing position counts as deleted, so a retire rerun after a crash between the two steps completes it. A named subscription with no record entry rejects with `RetireRejectedError` and reason `not-declared`, and the retire deletes nothing for it. A target that names only a topic, `{ topic }`, retires the topic, and only the namespace that owns it may do so. It reads every subscription the topic's index lists and refuses with `RetireRejectedError` and reason `active-subscriptions` while any of their entries is active, skipping an index member that has no entry, such as one a crashed first declaration left. It then writes the topic's entry as retired by compare-and-set and deletes the topic's stream, so a rerun after a crash completes it. A retire from another namespace is refused with reason `not-owner`, and a topic with no record entry with reason `not-declared`. An emit to a retired topic rejects with `PublishRejectedError` and reason `retired`. Targets are retired in order, so a rejection leaves the ones before it retired. An instance that has not started runs `declare()` and `retire()` any number of times, one at a time, and `start()` after them, so a deploy step can reconcile, recreate and retire on one instance and then start it. A call made while another of the three runs rejects with `FlumeBusyError`, and any of them after `start()` rejects with `FlumeAlreadyStartedError`. Topics and subscriptions are registered before the first of the three, and a `topic()` or `on()` after it throws `RegistrationClosedError`, so every call works from one declaration. Each of the three takes an optional `signal` and `deadlineMs`, as in `flume.declare({ deadlineMs: 10_000 })` and `flume.retire(targets, { signal })`. The call ends at its deadline, 30 seconds by default, with `DeadlineExceededError`, or when the signal aborts with the signal's reason, and a `stop()` ends it with `FlumeStoppedError`. Before it rejects it closes the connections it opened, and when that close fails too it rejects with `RollbackFailedError` naming both errors. A `start()` that fails while a `stop()` is under way leaves that close to the stop, which closes the connections by its own deadline. A `start()` stops preparing subscriptions one second before its deadline, or halfway through a deadline under two seconds, and keeps the time left, its rollback reserve, to stop the subscriptions it already prepared before it closes, so a start that reaches its subscriptions only inside the reserve rejects then. A failed preparation, an abort of its signal or a `stop()` ends the preparations at once, and the stops still have until the deadline. When they are still running at the deadline, it rejects with `WorkerRollbackFailedError` naming its failure and the `DeadlineExceededError` that cut them, and its close ends the connections at once, which can leave a broadcast subscription's position behind until it is removed as dead, as after a crash.

A deployment whose services may not create broker resources runs `declare()` from a deploy step with admin credentials, and starts each service with `await flume.start({ declare: "verify" })`. A verifying start reads every record entry and broker resource and writes none: it creates no topic, no competing position and no entry, and it never overwrites an entry, so a setting the record holds differently is only reported as drift. A subscription whose own entry or whose topic's entry is missing ends terminal with reason `not-declared` instead of waiting for the owner, and the others start. An emit to a topic this instance declared but whose entry is missing rejects with `PublishRejectedError` and reason `not-declared`. A broadcast subscription still creates its own position, since each instance reads one of its own. `declare` defaults to `"create"`, and any other value is refused with `InvalidFlumeConfigurationError` naming `start.declare`.

<!-- snippet
import { EventHandler, Flume } from "@joaofnds/flume";
import { charge } from "./billing-topology";

declare const flume: Flume;
declare const chargeHandler: EventHandler;
-->
```ts
const chargeHealth = flume.on(charge, chargeHandler);
await flume.start();

const outcome = await chargeHealth.terminal;
if (outcome.status === "terminal") {
  console.error("Charge subscription ended", outcome.scope, outcome.reason, outcome.cause);
}
```

`flume.ended` and `worker.ended` resolve on intentional shutdown or a failure that ends the worker. After startup commits, a subscription-local failure defaults to isolation. A binding refusal during startup rolls back the whole run. To stop a running worker on a local failure, return `"stop"` from the optional synchronous `onConsumerEnded(failure)` policy. A connection failure ends every dependent subscription. The worker outcome includes the affected subscriptions, the original failure, and any errors collected during cleanup. The subscription state changes even when a handler is still busy. On a requested stop, `ended` reports `stopped` and cleanup errors reach the callers of `stop()`. A producer can observe the connection directly through `broker.lifetime`.

A recoverable native end reaches the same policy with `status: "stalled"` before a replacement dials. For `recovery: "replace-reader"`, return `"revive"` to replace that reader or `"isolate"` to end its subscription. For `recovery: "replace-connection"`, return `"reconnect"` to request a new connection or `"stop"` to veto it. Returning `undefined` uses the adapter default. If several hosts share a connection, any attached host can veto replacement. Read the terminal observation for the outcome of an unsuccessful recovery.

## Concepts

**Names.** Topic names, namespaces and subscription names are lowercase letters,
digits and hyphens, in segments joined by single dots, such as `orders.created`.
A topic name is at most 128 characters, and a namespace or a subscription name at
most 64. Any other name throws `InvalidNameError` naming its kind and value.

**Event handler.** Anything with `handle(event): Promise<void>`. The handler is the
durable unit. `event.payload` is your decoded value. `event.id` is the ID the
producer assigned and `event.producer` is the namespace that emitted it. The two
together name the logical event. `event.deliveryCount` is the broker's attempt
count. `event.dispatchedAt` is the producer's timestamp.
Flume never checks a payload against the type argument of `Event<T>` or
`EventHandler<T>`. The codec decodes the bytes and the handler receives the result
as it is, so validate the payload in the handler before using it as application
data, and throw `PermanentFailure` to park one that can never be valid.

<!-- snippet
interface Payments {
  charge(orderId: string, cents: number): Promise<void>;
}
-->
```ts
import { Event, EventHandler, PermanentFailure } from "@joaofnds/flume";

type Charge = { orderId: string; cents: number };

function isCharge(value: unknown): value is Charge {
  if (typeof value !== "object" || value === null) return false;
  const { orderId, cents } = value as Record<string, unknown>;
  return (
    typeof orderId === "string" &&
    typeof cents === "number" &&
    Number.isSafeInteger(cents) &&
    cents > 0
  );
}

class ChargeCard implements EventHandler {
  constructor(private readonly payments: Payments) {}

  async handle(event: Event) {
    if (!isCharge(event.payload)) throw new PermanentFailure("not a charge");
    await this.payments.charge(event.payload.orderId, event.payload.cents);
  }
}
```

**Per-handler durability.** Each `on(topic, name, …)` is an independent subscription
with its own consumer group and cursor. A failing handler retries without blocking its
siblings on the same topic. Names are scoped by the `Flume` namespace, so the same
handler name in two services never collides.

**No ordering.** Flume does not preserve publish order, within a subscription or
across subscriptions. Each replica runs up to its slot count of handlers at
once, a retried delivery returns after later events, and each subscription
advances on its own. Handlers must produce the right result for any order of
delivery.

### Declaring a generation

Share a handler-free `TopologyManifest` between deployment code and the
application. Each live topic and its members’ parking destinations belong to
one partition. A storage limit for parking applies across that partition,
including all broadcast instances.

<!-- snippet
import { EventHandler, Flume } from "@joaofnds/flume";

declare const app: Flume;
declare const chargeHandler: EventHandler;
-->
```ts
import { Topic, TopologyManifest } from "@joaofnds/flume";

const topology = new TopologyManifest({
  generation: "blue",
  topics: [{
    name: "orders",
    subscriptions: [{ namespace: "billing", name: "charge", startFrom: "new" }],
  }],
});

const charge = topology.member(new Topic("orders"), { namespace: "billing", name: "charge" });
app.on(charge, chargeHandler); // app has namespace "billing"
await app.start();
```

A competing membership defaults to `startFrom: "new"` and five attempts.
A broadcast row requires a stable `instanceId`. Each named namespace must
match the application using its declaration. An omitted namespace denotes an
unscoped membership. An empty subscription list declares a producer-only route.
The manifest accepts 1–64 live topics, up to 256 memberships across the
generation, and 1–20 attempts per membership. Names follow the rule under
Concepts. JavaScript enumerates the own keys of each plain declaration object
during validation, so apply an input size limit before parsing externally
supplied declarations.

`topology.revision` is canonical declaration text. Reordering topics or
members, or spelling out their defaults, preserves that revision. First
enrollment records the start position at the broker. Constructing a manifest
performs no I/O. Backend-specific provisioning, permissions and activation
belong to the deployment owner.

**Publishing and retrying.** An ordinary `emit(topic, payload)` creates an event
ID and resolves with no value, so a producer that needs the ID after a
successful publish supplies its own with `{ id }`. An ID is 1 to 128 printable ASCII characters,
and `emit` rejects any other with `InvalidEventIdError` before sending. If the producer may retry the same event after a failed publish response,
store and reuse the ID under the same producer namespace. A failed publish
rejects with one of three errors, each carrying the event ID, generated IDs
included, as `eventId`, the reason as `reason`, and the broker's own error, when
there is one, as `cause`. A `PublishRefusedError` was
not stored, and a retry can succeed once its reason, such as `disconnected` or
`window-full`, clears. A broker that answers that it cannot take the write
right now, such as a Redis server still loading its dataset or a NATS stream
whose servers are all down, refuses with `unavailable`. A `PublishRejectedError` was not stored, and a retry
fails the same way until the topology or the message changes. Its reason is
`retired` for a topic whose record entry is retired, read on the first emit to
a topic the instance did not declare, at the start for one it did, and again
when the broker reports the topic's stream gone, which otherwise rejects with
`lost`. A topic entry that is not a valid record entry, or that holds a value
outside a declaration's bounds, rejects with `invalid-record`, and one of a
record version this release cannot read with `unsupported-record-version`.
That first read of a topic's entry can fail on its own. While the broker's
connection is down, the emit refuses with `disconnected` without reading. A
read the broker refuses for permission rejects with `permission`, as does a
publish the broker refuses for permission, and any other
failed read, or one with no answer before the publish deadline, refuses with
`record-unavailable`. A
`PublishUnknownError` may already be stored. Its reason is `deadline` when the
broker confirmed nothing before the publish deadline, and `unclassified` when the
adapter threw an error of none of the three classes, which it carries as
`cause`. `RetireRejectedError` and `TopologyWriteRefusedError` carry their
reason the same way.

<!-- snippet
import { Flume } from "@joaofnds/flume";

declare const flume: Flume;
declare const order: { readonly id: string };
declare const outboxEntry: { readonly id: string };
-->
```ts
await flume.emit("order.placed", { orderId: order.id }, {
  id: outboxEntry.id,
});
```

Two producer namespaces may use the same ID independently. A producer is
responsible for assigning distinct IDs to distinct events. A delivery or a
replayed copy of the frame retains its logical ID. The broker may deliver it
more than once.

**Delivery limits.** Each subscription defaults to four execution slots per application
replica. The member's `execution.workload` selects its profile. A `"job"` has a
10-second handler deadline and a `"service-event"` has a 3-second deadline. A
broadcast member defaults to `"service-event"` and every other member to
`"job"`, so a competing member that handles service events declares
`workload: "service-event"`, as the service-event qualification workloads do.
Both profiles use a 30-second delivery lease by default. Declare overrides in the shared manifest so workers agree when they
attach. The resolved member exposes each field's value and its source.

<!-- snippet
import { TopologyManifest } from "@joaofnds/flume";

new TopologyManifest({
  generation: "blue",
  topics: [{
    name: "order.placed",
{{snippet}}
  }],
});
-->
```ts
subscriptions: [{
  namespace: "billing",
  name: "charge-card",
  maxAttempts: 3,
  execution: { slots: 2, handlerDeadlineMs: 8000 },
}]
```

Pass the handler's second argument, `{ signal }`, to work that supports
cancellation. Stopping the worker or reaching its deadline aborts the signal.
The Redis and NATS adapters also abort it when the connection the delivery
arrived on is lost, so an aborted signal does not mean the deadline passed.
A handler that ignores cancellation keeps its local slot until its promise
settles. Another replica can receive the same event after the lease expires.
Use the logical event ID when recording a side effect that must happen once.

**Retry and parking.** The default budget covers five broker deliveries.
A failed acknowledgement can spend a delivery even when no handler ran. When
the broker count exceeds the budget, Flume parks the original frame and
confirms parking before acknowledging the original. Throw `PermanentFailure`
from `@joaofnds/flume` inside the handler to request parking on the current delivery. Broadcast
parking belongs to the enrolled instance.

Redis and JetStream record the parking decision before sending the parking write.
Once recorded, a subsequent delivery consults that decision and can finish parking
or acknowledge an already confirmed record. A crash before the decision is recorded
retains ordinary at-least-once handler semantics. Commit your business effect and
its receipt together, keyed by event ID and effect scope.

Each member inherits eight parking attempts over four minutes, one active attempt
per sink, and a five-second attempt deadline. Nominal spacing doubles from five
seconds to thirty, with equal jitter at each step. Tune individual fields through
the manifest member's `parkingRetry`. A full authority keeps the original pending.
After exhaustion the operator verifies recovery and permits one trial. The adapter
guides describe the evidence required to do so.

**Operator replay.** Use a dedicated operator credential, the adapter's parking
transport, and a local `ReplayIntentStore` from `@joaofnds/flume/operator`.
`ReplayIntentStore.open` needs an existing directory. Keep it on persistent
local storage, with access restricted to the operator.
The following example assumes `parking` is the registered member's parking address
and `transport` is the adapter's scoped operator transport. In this example, the host's
`requests` table has one unique row per operator action. Its `insertIfAbsent`
returns the saved row, including when a caller retries after losing the reply.

<!-- snippet
import { Topic } from "@joaofnds/flume";
import { ParkedEvent, ParkingOperator, ParkingTransport, ReplayIntentStore } from "@joaofnds/flume/operator";

interface ReplayRequestRow {
  readonly requestId: string;
  readonly event: ParkedEvent;
}

declare const directory: string;
declare const transport: ParkingTransport;
declare const parking: Topic;
declare const actionId: string;
declare const selectedPosition: string;
declare const requests: {
  find(actionId: string): Promise<ReplayRequestRow | undefined>;
  insertIfAbsent(actionId: string, row: ReplayRequestRow): Promise<ReplayRequestRow>;
};
-->
```ts
const store = ReplayIntentStore.open(directory)
const operator = new ParkingOperator(transport, store)
let request = await requests.find(actionId)
if (!request) {
  const { entries } = await operator.list(parking)
  const selected = entries.find(row => row.status === "ready" && row.event.position === selectedPosition)
  if (!selected || selected.status !== "ready") throw new Error("Selected parking record is unavailable")
  request = await requests.insertIfAbsent(actionId, {
    requestId: operator.newRequestId(),
    event: selected.event,
  })
}
const intent = await operator.accept(parking, request.event, request.requestId)
await operator.relay(parking, intent.id)
console.log(store.get(intent.id)?.state)
await store.waitForRetirement()
```

On lost acceptance, resume with the
same request and immutable event evidence. Acceptance saves the envelope before
returning, so expiry of the source no longer prevents that request from resuming.
A relay call spends one eligible reservation per selected intent. Schedule the
next call using its persisted `nextEligibleAt`. The default cap is five reservations
in five minutes with two concurrent sends. To change the policy, pass it as the
second argument, as in `ReplayIntentStore.open(directory, { maxAttempts: 3 })`.
Omitted fields keep their defaults, each field accepts a bounded range such as
1 to 10 reservations or 1 to 4 concurrent sends, and `store.policy` shows the
resolved values. The first open saves the policy in the directory. A later open
without a policy reuses it. A later open with a policy resolves its omitted
fields to the defaults and throws unless the result equals the saved policy, so
pass the same complete policy every time, or none. Inspect an exhausted intent's last
outcome and `possiblePublication` before intervening. A terminal receipt releases
the payload and counts its retained metadata against the byte limit until pruning.
After the receipt horizon
expires, resuming an old receipt cannot initiate a new publication. During shutdown,
`waitForRetirement()` waits for outstanding physical sends and sender callbacks.


JetStream retries transient handler failures using a broker-held delayed
negative acknowledgement. The default nominal interval doubles from one
second to a 100-second cap. Each actual delay is sampled between half the
nominal interval and the full interval. Redis reclaims pending entries using
its idle threshold and sweep interval. Adapter-specific settings and examples
are in the [JetStream guide](../flume-nats/README.md) and the
[Redis Streams guide](../flume-redis/README.md).

**Delivery mode.** `Competing` shares one subscription across workers.
`Broadcast` gives each enrolled instance its own position. Use the stable
instance name from the manifest when binding the handler. The deployment
operator supplies the adapter with the grant and runtime credentials for
that incarnation.

<!-- snippet
import { EventHandler, Flume, Topic, TopologyManifest } from "@joaofnds/flume";

declare const manifest: TopologyManifest;
declare const flume: Flume;
declare const handler: EventHandler;
-->
```ts
const cache = manifest.member(new Topic("config.changed"), {
  namespace: "billing", name: "reload-cache", delivery: "broadcast", instanceId: "east",
});
flume.on(cache, handler);
```

**Start position.** `startFrom: "new"` (default) starts after the broker frontier
recorded at first enrollment. `"beginning"` includes history retained at that
frontier. A worker reopening an enrolled subscription resumes its position.

### Recovering a deployment operation

Keep the journal on a private, local filesystem shared by the deployment's
operator processes. `GenerationCutover` uses an independent infrastructure
record of the active generation. Each recovery attempt atomically replaces
the previous reservation token before it can change ingress. A late commit
with a superseded token must fail. Opening a replacement generation requires
evidence covering pending, unread and uncertain work. The operator closes
ingress again before checking coverage, including when a recovery attempt
resumes from the checkpoint the journal saved for an earlier attempt.

Read-only coverage checks share a 30-second budget per cutover attempt.
Override it with `{ evidenceTimeoutMs }` in the third constructor argument.
Implementations of `GenerationDomain.reconcile` use its `readEvidence`
argument for host queries and a native deadline for each idempotent write.
Remote evidence services need their own query deadline if a controller exits.

If an interrupted trim or purge permanently loses its settlement evidence,
inspect `journal.status().pending`. The deployment owner can call
`journal.retirePendingRetention(operationId, fence)` with a controller that
revokes the submitting credential, retires outstanding operations, and
verifies the original resource identities at every eligible endpoint.
Recovery keeps the exact cutoff and records the original outcome as
`unknown`. Any further deletion needs fresh evidence.

## Configuration

Pluggable seams, all injected into `Flume`. A Flume built with only a namespace
and a broker uses `JsonCodec`, `SystemClock`, `SystemRandom` and `LoggingProbe`.

- **`Codec`** controls serialization. By default `JsonCodec` writes what
  `JSON.stringify` writes, refuses a value `JSON.stringify` cannot write, and
  refuses a payload past 60 KiB. Handlers receive what `JSON.parse` returns. A
  codec can implement `encodeInto(value, destination)` for binary formats.
  `emitEncoded(topic, bytes)` checks the size and copies bytes a caller already
  encoded. The receiving codec must understand those bytes.
- **`publishDeadlineMs`** bounds how long `emit` waits, counted from the call,
  for room in the publish window and for the broker's confirmation. It accepts
  100 through 10000 ms and defaults to 5000. The window holds up to 1,024
  publishes or 2 MiB of encoded frames until the broker settles each one, and
  admits waiting publishes in call order. A publish still waiting for room at
  the deadline rejects with `PublishRefusedError`, reason `window-full`, and is
  never sent. A publish sent but unconfirmed at the deadline rejects with
  `PublishUnknownError`, reason `deadline`, and keeps its room in the window
  until the broker settles it. Encoded
  payloads are limited to 60 KiB, live frames to 64 KiB, and parking frames to
  80 KiB.
- **`Clock`** gives wall time, monotonic time and cancellable timers, and
  **`Random`** gives jitter fractions and event ids. Pass `FakeClock` and
  `FakeRandom` in tests. A Flume built without them uses `SystemClock` and
  `SystemRandom`, the only code that reads the process's time and randomness.
  `dispatchedAt` is stamped from the clock's wall time, and deadlines and
  handler timing use its monotonic time.
- **`Probe`** reports publishing through `published` and `publishFailed`,
  processing through `processed`, handler failure through `failed`,
  acknowledgement failure through `ackFailed` and parking through
  `deadLettered`. Optional `consumerEnded` reports the affected subscription and its reason. Optional `policyFailed` reports a problem applying the host policy. Optional `settlementFailed` reports a failed nack, parking write or lease extension, with the stage that failed, `handlerInvoked` each handler call, and `retryFallback` a retry delay hook that returned an invalid value or a promise, or threw, so the default delay applied. Delivery callbacks receive frozen subscription and message
  metadata, including the broker ID and delivery count. Failure callbacks receive
  the error name and message. Flume calls the probe after the broker operation
  and contains both thrown errors and rejected callbacks. `processed` and
  `deadLettered` fire only after the broker confirms the acknowledgement. On
  Redis, `XACK` has removed the entry from the group's pending list. On
  JetStream, the server has replied to the acknowledgement. An acknowledgement
  the broker does not confirm reports `ackFailed`, and the broker may deliver
  the event again. `LoggingProbe` writes a
  structured JSON line per event. Supply a `ProbeLogger` to send those records
  to your logging system. Its `info`, `warn` and `error` methods each receive
  the event name, such as `flume.processed`, and a record of fields. `FakeProbe` records callbacks in tests.

The Redis adapter documents connection settings, reclaim, broadcast membership,
operator-controlled retention and dead-letter redrive. [Redis adapter guide](../flume-redis)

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

To run producing and consuming as separate tiers, such as an API that only emits
and a worker pool that only processes, give each tier its own `Flume`. A `Flume`
with no registered handler is a publish-only process. It publishes once its broker
is connected and never needs `start()`.

## Release qualification

A release of the Flume packages or of `@joaofnds/throughput` is published only
from a CI run in which every qualification cell passed against the exact
archives being published. The release script refuses to publish when an
archive's bytes or version, or the checked-out revision, differ from what was
qualified. Each cell installs the
packed `@joaofnds/flume`, `@joaofnds/flume-redis`, `@joaofnds/flume-nats` and
`@joaofnds/throughput` archives into an empty project and drives them against
real brokers in Docker. The matrix runs once on Node 24.22.3 and once on
Node 26.13.1. It covers the quickstart and tuning examples, the broker fault
suites, and steady, burst and backlog workloads for jobs and service events on
both adapters. Other Node versions satisfy the packages' `engines` range but
are not qualified, and neither is running the packages under Bun.

Each adapter names the exact `@joaofnds/flume` version it was qualified with as
a peer dependency, and `@joaofnds/flume-redis` names the exact
`@joaofnds/throughput` version as a dependency. A core release also releases
both adapters, and a throughput release also releases `@joaofnds/flume-redis`,
so the latest versions install together as one qualified set. The core is a
peer so that your application and the adapter share one copy of it, since with
two copies the core does not recognize the errors the adapter throws. Upgrade
the core and the adapters together. Bun 1.4.5 installs a core version other
than the adapter's peer version without a warning, and the adapter then runs
against a core it was not qualified with.

The qualified brokers are Redis 8.10.3 through `redis@6.3.1` and NATS Server
2.15.3 through the 3.4.0 `@nats-io` clients, and no other server or client
version is qualified. The adapters declare these exact peer versions. Redis
runs as a primary and one asynchronous replica, and NATS runs three servers
with separate file stores and three-replica streams. Every client
authenticates over plain TCP. TLS, managed broker services, Redis Sentinel and
Redis Cluster are not qualified. The
[Redis](../flume-redis/README.md#qualified-deployment-profile) and
[JetStream](../flume-nats/README.md#qualified-deployment-profile) guides give
each broker's settings and limits.

The workloads follow two reference shapes. A job queue has one competing
subscription served by four replicas with four slots each. It receives 100
jobs per second, with a burst of 250 per second for 10 seconds. Payloads are
85% 1 KiB, 14% 4 KiB and 1% 60 KiB, and handlers take 20 ms for 90% of jobs,
50 ms for 9% and 200 ms for 1%. A service event feeds two competing
subscriptions, each served by two replicas with four slots. It receives 200
events per second, with a burst of 400 per second for 5 seconds, and every
event produces one effect per subscription. Payloads are 90% 512 B, 9% 4 KiB
and 1% 60 KiB, and handlers take 5 ms, 20 ms and 100 ms in the same
proportions. Workers use the default transport, slot and reclaim settings.
Each handler commits its effect and receipt under the event ID. An independent
ledger then requires every confirmed publish to have exactly one committed
effect per subscription.
[Measurement rules](../flume-bench/README.md#resilience-qualification-measurements)

Each 60-second steady window must settle at least 5920 of its 6000 job effects,
or 23856 of its 24000 service-event effects. Every burst publish must be
confirmed and every effect must reconcile after ingress stops. The backlog case
publishes 15 minutes of jobs, or five minutes of events, while every worker is
stopped. The broker must retain all of it, each subscription must settle its
first effect within 60 seconds of the workers' return, and every effect must
then reconcile.

The Redis failover suite cuts replication so the replica misses confirmed
publishes, kills the primary under load, and recovers the way an operator
would. It promotes the replica, copies the missing records back from the old
primary's retained append-only file, issues a fresh worker credential and
restarts the workers. Redis replicates asynchronously, so a promoted replica
can lack confirmed publishes, and recovering them needs the old primary's
append-only file. The JetStream suite kills the stream leader under load and
the remaining servers elect a new one. In both, each subscription must settle
its first effect after the failure within five minutes of the kill, and within
60 seconds of the recovered broker becoming available. The
[primary loss](../flume-redis/README.md#recover-from-a-primary-loss) and
[server loss](../flume-nats/README.md#recover-from-a-server-loss) runbooks give
the operator's steps. Other suites hold a handler across six worker replacements, cut a generation over on
each broker, refuse a missing registered topology, replay parked records, and
kill a controller during Redis memory-pressure recovery. The quickstart also
checks, through a separate client, that a publish whose reply was lost was
accepted.

Qualification shows that a release keeps up with the reference rates using
the default settings, with Redis at a fixed 1 ms fsync cost and each JetStream
file store on tmpfs. It does not find the rate at which a release falls behind,
so higher rates and tuned settings beyond the tuning examples are not
qualified. The broker guides say what the qualified storage means for yours.
[Part D of the benchmark report](../flume-bench/REPORT.md#part-d-release-qualification-of-the-current-adapters)
gives the figures that local runs of this matrix measured and the machine they
ran on. Every broker in the qualification shares one Docker host, so the suites cover
process, network and retained-volume faults on that host. A failure of the
physical host, its power or its storage controller takes every replica down
together and lies outside what qualification shows. Broker backup and restore
have not been rehearsed, so restoring Redis or JetStream data from a backup is
not qualified.

## Testing

Use `@joaofnds/flume/testing` to drive handlers with no Redis:

```ts
import { Flume, JsonCodec } from "@joaofnds/flume";
import { FakeBroker, FakeClock, FakeProbe, FakeRandom } from "@joaofnds/flume/testing";

const broker = new FakeBroker();
const flume = new Flume({
  namespace: "test",
  broker,
  codec: new JsonCodec(),
  clock: new FakeClock(),
  random: new FakeRandom(),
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
