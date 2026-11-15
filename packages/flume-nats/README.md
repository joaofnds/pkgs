# @joaofnds/flume-nats

NATS [JetStream](https://docs.nats.io/nats-concepts/jetstream) broker adapter for
[`@joaofnds/flume`](../flume) — durable, at-least-once event processing backed by a
JetStream stream and per-handler durable consumers.

```ts
import { Flume, JsonCodec, SystemClock, LoggingProbe } from "@joaofnds/flume";
import { NatsStreamsBroker } from "@joaofnds/flume-nats";

const broker = new NatsStreamsBroker({ nats: { servers: "nats://localhost:4222" } });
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
await flume.emit("order.placed", { orderId: "ord_123", cents: 4200 });

try {
  await flume.stop();
} finally {
  await broker.close();
}
```

## Install

```
pnpm add @joaofnds/flume @joaofnds/flume-nats @nats-io/transport-node @nats-io/jetstream
```

`@nats-io/transport-node` and `@nats-io/jetstream` are peer dependencies — bring your
own client version.

## How it maps onto JetStream

- **One stream** (`flume`) binds the `flume.>` wildcard. Each topic becomes
  `flume.{topic}` without escaping, so topic names must form valid NATS publish
  subjects. This also captures the `{topic}:dead:{name}` dead-letter subjects the core
  Worker produces without per-topic setup.
- **One durable consumer per (topic, subscription)**, keyed like Redis's per-stream
  group. Competing consumers share a durable and JetStream load-balances across the
  bound clients; **broadcast** appends the `instanceId` so every instance owns a durable
  and sees every event.
- **Delivery count** comes from JetStream's `deliveryCount` (1 on the first delivery,
  broker-tracked on redelivery); `nack()` maps to `nak()` and `ack()` to a fire-and-forget
  `msg.ack()`. `max_deliver` is unlimited, because the core `Worker` owns the dead-letter
  decision and acks to stop redelivery.

## What a resolved call means

`publish()`, and so `emit`, resolves only after the server's PubAck, which says the stream
has stored the message. How long it survives a server crash after that depends on the stream's
storage and replication. `ack()` resolves once the client has queued the ack, without waiting
for the server, so it resolves even while the connection is stalled, and the client does not
reject it after the connection has closed either, so `ackFailed` does not fire on this
adapter. An ack the server never receives redelivers the message after `ackWait`, which
at-least-once delivery allows, and skipping the confirmation saves a round trip per message.

## Connection loss

The adapter reconnects without limit by default (`maxReconnectAttempts: -1`, overridable
through your connection options), so consumers resume once the server is back, however
long it was gone. While the connection is down, each consumer reports `consumerStalled`
with reason `connection_lost` to the broker probe after two idle-heartbeat intervals,
and again every interval until, after the reconnect, it asks the
server for messages or reports a stall of its own, such as `consumer_not_found` for a durable
deleted during the outage. If you set a finite `maxReconnectAttempts`, the client closes the
connection once those attempts run out, and each consumer reports `consumerStopped` with the
cause.

`idleHeartbeat` sets that interval in milliseconds, defaulting to 15,000, so an outage
is first reported after 30 seconds by default. It accepts whole milliseconds from 500
through 30,000. Pull requests expire after twice the heartbeat interval; that expiry
also sets the client's jittered retry delay for a missing durable. Smaller values
shorten recovery waits and increase heartbeat, pull, and retry traffic. Keep the default
unless you need a different recovery cadence.

An `emit` made while the connection is down never hangs. Each request it makes to the server
waits at most 5 s, so while the client is reconnecting the emit rejects with the client's
`TimeoutError` after 5 s, and once a finite budget has closed the connection it rejects with
the client's connection-closed error instead. The core probe reports either through
`dispatchFailed`. A rejected emit can still have been stored, because the client may send the
buffered publish once it reconnects, so emitting it again can deliver the event twice.

## Stream loss

If the `flume` stream is deleted while the broker runs, the adapter recreates it with its
default settings, so to recreate the stream with settings of your own, stop every broker
first. A `publish()` that finds no stream recreates it and publishes once more. Each running
consumer reports `consumerStalled` with a reason naming the missing durable or stream,
recreates the stream if no other client has, recreates its durable, and, with the default
heartbeat interval, resumes within about a
minute. A consumer that was cut off when the stream went resumes within about a minute and a
half of its reconnect. The messages the deleted stream held are gone. Every message in the
recreated stream arrived after the loss, so a durable the consumer recreates starts from the
stream's first message, even for a subscription that starts from new messages only. A durable
that `consume()` creates on a broker started after the loss still starts at the subscription's
own position, so it skips what the recreated stream already holds.

If only a durable is deleted and its stream survives, the consumer keeps reporting the stall
and nothing is recreated, because a new durable cannot take up the deleted one's position. It
would either skip the stream's backlog or deliver all of it again.

## Performance

The adapter dispatches up to `concurrency` deliveries at a time (default 10; 1 means
serial delivery). Unlike the Redis adapter, where `readCount` is the `XREADGROUP` batch
size and dispatch is batch-gated on the slowest handler, this is a sliding pool: a new
pull starts as soon as any in-flight delivery finishes. The JetStream pull buffer that
backs it (`max_messages` = `max(concurrency, 2)`) is derived, not caller-set — two is the
smallest buffer the client can make progress on, so `concurrency: 1` still asks for a
buffer of 2. That second buffered message's server-side `ackWait` clock runs while the
first is handled, so a handler whose duration approaches `ackWait` risks its redelivery.

The adapter defaults the connection to `noAsyncTraces: true` (overridable via your
connection options) to skip the client's per-request stack capture. Confirmed publishes
keep their JetStream PubAck, so durability is unchanged. Together with fire-and-forget
acks this puts throughput within ~1–1.6× of the Redis adapter (see
`@joaofnds/flume-bench`), up from ~21× slower.

Those figures were measured on the deprecated `nats` v2 client, before the `@nats-io/*` v3
port; the sweep has not been re-run on v3.

## Capabilities

It passes the `@joaofnds/flume-tck` broker contract for `redelivery`,
`startFromBeginning`, and `broadcast`. Dead-letter **redrive** is not yet implemented
(`redrive: false`); dead-lettering itself works (the Worker publishes to a dead subject
and acks), only the replay utility is pending.

## License

Apache-2.0. See [LICENSE](LICENSE).
