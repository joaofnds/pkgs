# @joaofnds/flume-redis

Redis Streams broker adapter for [`@joaofnds/flume`](../flume) — durable,
at-least-once event processing backed by Redis Streams, using **only plain
commands** (`XADD`, `XREADGROUP`, `XACK`, `XAUTOCLAIM`) and **never `EVAL`/Lua**.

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

This adapter never scripts. Measured against a BullMQ baseline it runs at **~1.0
commands/msg and 0.00 Lua/msg**, versus BullMQ's ~32–37 commands/msg and ~2 `EVAL`/msg.
The no-scripting / portability win is the point; the throughput win (≈1.4–7× on every
variant) is the supporting act.

The price Streams charge: no native delayed delivery, so retry timing is reclaim-driven
and coarse rather than scheduled to the millisecond.

## Install

Published to GitHub Packages under the `@joaofnds` scope.

```
bun add @joaofnds/flume @joaofnds/flume-redis redis
```

`redis` is a peer dependency — bring your own client version. `@joaofnds/flume` (the
core) and `@joaofnds/throughput` (the reclaim throughput gate) are pulled in
automatically.

## Options

```ts
new RedisStreamsBroker({
  redis: { url: "redis://localhost:6379" },
  generation: "v2",                // generation shared by producers and consumers (default v2)
  consumerName: "billing-worker-1", // identity within a competing group (defaults to a fresh UUID)
  instanceId: "billing-worker-1",   // identity of a broadcast group (defaults to the broker's fresh UUID)
  readTimeout: 5000,                // integer >= 1: the XREADGROUP BLOCK, in ms
  readCount: 10,                    // 1–512: batch size, claim page size, in-flight concurrency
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

`reaper.trim` is opt-in and off by default: live streams are never length-trimmed, since
that would drop entries a slow group still needs.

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

`publish()`, and so `emit`, resolves once Redis has replied to the `XADD`, which means the
entry is in the stream. `ack()` resolves once Redis has replied to the `XACK` that carries it.
The acks a consumer requests before its next flush share one `XACK`, so when that command
fails every one of them rejects, and the core reports each as `ackFailed`. How long a write
survives a Redis crash after the reply depends on the server's persistence settings.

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
