# @joaofnds/flume-redis

Redis Streams broker adapter for [`@joaofnds/flume`](../flume) — durable,
at-least-once event processing backed by Redis Streams, using **only plain
commands** (`XADD`, `XREADGROUP`, `XACK`, `XAUTOCLAIM`) and **never `EVAL`/Lua**.

Before starting producers, use your administration connection to provision each live
and parking stream in its intended generation. For a new billing subscription the
following registration creates an empty stream and a durable group. Repeat provisioning
only after verifying an existing group's position. Redrive requires its live destination
to exist.

```ts
import { DeliveryMode, Topic } from "@joaofnds/flume";
import { RedisAddresses } from "@joaofnds/flume-redis";

const addresses = new RedisAddresses("v2");
const live = new Topic("order.placed");
const registration = { topic: live, namespace: "billing", name: "charge-card", delivery: DeliveryMode.Competing };
await admin.xGroupCreate(addresses.stream(live), addresses.group(registration, ""), "$", { MKSTREAM: true });
const parking = new Topic(live.name, { namespace: "billing", subscription: "charge-card", delivery: DeliveryMode.Competing });
await admin.xGroupCreate(addresses.stream(parking), "billing-parking-inspection", "0", { MKSTREAM: true });
```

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

The host owns the Redis connection. Call `flume.stop()` to stop that worker and
`broker.close()` when every caller has finished using the shared broker.

## Observing a connection or consumer

Read `broker.lifetime.state` for the shared writer and `handle.lifetime.state` for
the handle returned by `broker.consume()`. A driver reconnect can move a running
consumer to `stalled` and back to `running` on the original group. Each lifetime's
`terminal` promise resolves once. Intentional shutdown yields `stopped`. On a
permanent failure, the outcome carries its `reason`, `scope`, and driver cause.

A lost read socket affects its subscription. A terminal writer affects all
subscriptions sharing that broker. Redis reports a missing group on a read. While
a handler is busy, the heartbeat also checks that group with a one-entry
`XPENDING` query. A handler can still be executing after a terminal outcome.
Its attempt to acknowledge through that closed consumer will reject.

## Why a plain-command adapter

BullMQ moves jobs between states with **server-side Lua scripts**, and Redis runs Lua on
its single command thread, blocking the whole server for the script's duration. Under
load that serializes every other client; on managed Redis, `EVAL` is often throttled,
priced per-command, or constrained in cluster mode.

This adapter uses plain Redis commands for publication, delivery, settlement and
reclaim. The historical comparison with BullMQ records its workload and software
versions in the [benchmark report](../flume-bench/REPORT.md).

The price Streams charge: no native delayed delivery, so retry timing is reclaim-driven
and coarse rather than scheduled to the millisecond.

## Install

Published to GitHub Packages under the `@joaofnds` scope.

```
bun add @joaofnds/flume @joaofnds/flume-redis redis@6.3.1
```

The adapter uses the Redis 6.3.1 peer for native queue and socket retirement. The package brings in Flume core and the throughput gate.

## Reader recovery

The Redis client reconnects an existing reader first. After its native attempts end with a transient failure, Flume can replace the reader and bind its existing group. One subscription can start five replacements per rolling minute. Readers share ten starts per minute and two concurrent attempts per broker. A missing group requires operator action.

Omit `redis.socket.reconnectStrategy` to inherit the driver's policy, or set it to
`false` to disable native retries. A synchronous strategy receives the native
zero-based retry count and cause. Return `false` or an `Error` to stop, or an
integer nominal delay from 25 through 10,000 ms. Flume adds up to 199 ms of
jitter within the 10,000 ms ceiling. An invalid return, a thrown exception or a
socket inactivity timeout ends the native retry loop. The driver can enter its
first reconnect immediately after losing a ready socket.

The default nominal delays start at one second, double after each failed start, and cap at 100 seconds. Flume samples between half the nominal delay and its full value before each attempt. Each attempt gets up to five seconds within a 60-second episode. The episode includes time spent retiring the previous reader. A subscription can reach its terminal state while a socket or resolver still holds its place. Override individual fields on `managedReplacement`.

```ts
new RedisStreamsBroker({
  redis: { url },
  managedReplacement: { attemptTimeoutMs: 2500 },
});
```

A synchronous `backoff({ attempt, owner, failure })` callback can return a nominal delay in milliseconds. Returning `undefined` selects the default curve. The same jitter, time, rate and concurrency limits apply. A thrown error, a promise or an invalid delay selects the default curve and can be observed via `onBackoffFallback`.

## Options

```ts
new RedisStreamsBroker({
  redis: { url: "redis://localhost:6379" },
  generation: "v2",                // generation shared by producers and consumers (default v2)
  consumerName: "billing-worker-1", // identity within a competing group (defaults to a fresh UUID)
  instanceId: "billing-worker-1",   // identity of a broadcast group (defaults to the broker's fresh UUID)
  readTimeout: 5000,                // integer >= 1: the XREADGROUP BLOCK, in ms
  readCount: 10,                    // 1–512: batch size, claim page size, in-flight concurrency
  transport: {
    publish: { maxCount: 64, maxBytes: 2 * 1024 * 1024, timeoutMs: 5000 },
    settlement: { maxCount: 16, timeoutMs: 5000 },
  },
  reclaim: {
    interval: 5000,                 // integer >= 1: floor between one consumer's reclaim turns, in ms
    minIdleTime: 30000,             // integer >= 0: how long a message sits unacked before a peer may claim it
    throughputThreshold: 1000,      // finite >= 0: claim only while THIS consumer's throughput is below this, in msg/s
  },
  broadcast: { heartbeatInterval: 10000, heartbeatTtl: 30000 },
  reaper: { interval: 30000, trim: false },
});
```

`reclaim.throughputThreshold` is **per-consumer**: the gate compares it against the
throughput of the consumer whose group is about to be claimed from, so one busy
subscription can no longer hold another subscription's recovery shut. (It was broker-wide
before; the name, the type and the default of 1000 are unchanged, and at any given value
the gate is never less permissive than it was, and strictly more so for any consumer whose
peers took traffic in the window.) Of the two slow-consumer mitigations,
**`minIdleTime` above your max handler duration is the one of record** — set it
deliberately. The throughput gate is a secondary proxy for a peer process sitting
mid-handler, and no in-process number can observe that directly.

Every numeric option is parsed at construction, so a value outside its domain throws
instead of degrading somewhere deep in the adapter. The errors are exported and carry the
option name and the value: `InvalidTimeoutError`, `InvalidCountError`,
`InvalidIntervalError`, `InvalidIdleTimeError`, `InvalidRateError`, and
`InvalidBroadcastOptionsError`. `readTimeout: 0` is the one worth calling out: `BLOCK 0`
waits forever, and no client-side timeout in `@redis/client` 6.x will cut it short.
The read timeout leaves 5000 ms of headroom within the runtime timer range for the
read deadline. Reaper and heartbeat intervals also fit that timer range. The heartbeat
TTL is a safe integer greater than the heartbeat interval.

`redis.socket.socketTimeout` is optional. A connection that receives nothing for that
long is closed, and `@redis/client`'s default reconnect strategy does not reconnect after
a socket timeout. When you set one, the broker sends a `PING` on each connection every
half `socketTimeout`, replacing any `pingInterval` you passed, so an idle connection stays
open. An idle read connection otherwise hears from the server only once per
`readTimeout`, so a `socketTimeout` must be an integer from twice `readTimeout` up to
2147483647, Node's largest timer, or `InvalidSocketTimeoutError` is thrown at construction.
A `socketTimeout` of 0 arms no timeout in `@redis/client`, so the broker leaves it and your
`pingInterval` as they are.

Each broker gets a fresh UUID for its default consumer and instance identity.
Configure a unique `instanceId` for each named broadcast member. An intentional
stop destroys that member's Redis group, including its pending list and cursor.
Starting it again with the same ID creates a new group at its configured
`startFrom` position. With the default `new`, it skips entries already in the
stream. Competing groups keep their positions across stop. Competing replicas
must use distinct `consumerName` values when overriding the defaults.

Keep `reaper.trim: false` (the default) for retained production work. The
legacy opt-in sweep reads each group's oldest pending ID or last-delivered ID,
then issues `XTRIM MINID`. Group membership and pending state can change
between those operations. Heartbeat expiry can also remove a broadcast
group that still owns pending or unread entries. Preserve parking records for
redrive. Production retention requires privileged maintenance that fences stale
readers and membership changes and proves a settled prefix across all entitled
groups. That procedure is pending qualification.

## Redis addresses

Use the same `generation` for producers, consumers, and redrive tools that share Redis
state. Live streams, parking streams, consumer groups, heartbeat and registry keys,
and redrive receipts each have their own generation-scoped addresses. Topic names,
namespaces, subscription names, and broadcast instance IDs are encoded independently.
Use `streamFor(topic, generation)` from this package to resolve a physical Redis stream
for inspection. Pass a parking `Topic` to resolve its parking stream.

The `v2` default starts a fresh set of Redis streams and groups. Keys from the previous
address format stay in Redis at their original locations. Direct calls to `publish`
accept frames up to 64 KiB for live topics and 80 KiB for parking topics.

## What a resolved call means

`publish()` and `emit()` resolve when Redis returns the new entry ID for
`XADD NOMKSTREAM`. A missing destination produces `PublishOutcomeError` with
`outcome === "rejected"`. Local capacity and disconnected clients produce
`"refused"`. Losing a reply after submission produces `"unknown"`. Use the event ID
on the facade error for a host-controlled retry. Redis can retain both attempts.
Crash survival depends on the Redis persistence configuration.

Each broker uses a publish socket and a separate socket for settlement and
maintenance. The broker admits up to 14 readers alongside these two sockets.
Preparing a consumer reserves its place before the dial. The reader keeps that
place through recovery and releases it after its sockets and DNS requests retire.
Each client admits one DNS request at a time. If a native dial times out during
lookup, overlapping resolver calls receive `EAI_AGAIN` until the outstanding
request completes. The native reconnect strategy controls subsequent attempts.
A client that reconnects after reaching readiness can have one native retry
timer to finish during shutdown. Its scheduled delay can reach 2199 ms under
the inherited policy or 10000 ms with a callback. The broker holds the slot
until that timer finishes. If shutdown reaches its deadline first, reopening
waits for retirement.

All publishers sharing the broker share its count and byte window.
The window charges core staging, the payload copy and space for the wire buffer
before handing a command to the driver. `broker.publishWindow.snapshot()` reports
outstanding count and charged bytes. The default is 64 publishes and 2 MiB,
with 16 reserved settlement/control commands. The configurable ceilings are 128
publishes, 4 MiB and 32 settlement/control commands. Both deadlines default to
5000 ms and accept 100 through 10000 ms. A command whose reply misses its
deadline retires the affected socket. Commands still waiting in the SDK can be
aborted before send. The adapter retains charges for ambiguous writes until
the native socket closes. A deadline on one socket can therefore leave other
submitted commands on that socket uncertain.

A one-field override inherits the other admission limits. Inspect the immutable
`broker.transportSettings` before connecting to see each value, unit and source.

```ts
const broker = new RedisStreamsBroker({
  redis: { url: "redis://localhost:6379" },
  transport: { publish: { maxCount: 32 } },
});
broker.transportSettings.publish.maxCount; // { value: 32, unit: "operations", source: "override" }
broker.transportSettings.settlement.timeoutMs; // { value: 5000, unit: "ms", source: "default" }
```

Repeated `ack()` calls on the same delivery share one result. A consumer batches
concurrent acknowledgements of distinct deliveries into one `XACK`. Every caller
receives confirmation when Redis returns the full entry count. A zero or partial
count identifies too few entries to attribute success to any individual caller.
The entire batch receives `SettlementUnconfirmedError`. A missing reply also
leaves settlement unconfirmed. A full count confirms the group entries in this
generation. Same-generation reclaim can change which delivery attempt handles an entry.

## Dead-letter redrive

The adapter republishes stored bytes from a parking stream to the shared live topic.
It records the original ID in a set scoped to the parking stream after the republish.
A retry skips recorded IDs. An interruption between the publish and the receipt can
produce a duplicate.

```ts
import { DeliveryMode, Topic } from "@joaofnds/flume";

const parking = new Topic("order.placed", {
  namespace: "billing",
  subscription: "charge-card",
  delivery: DeliveryMode.Competing,
});
const result = await broker.redriveDeadLetters(parking);
// { redriven: 4, skipped: 1 }
```

For broadcast parking, use `DeliveryMode.Broadcast` and the instance ID that owned the
delivery.

## License

Apache-2.0. See [LICENSE](LICENSE).
