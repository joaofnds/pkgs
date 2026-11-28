# @joaofnds/flume-nats

NATS [JetStream](https://docs.nats.io/nats-concepts/jetstream) broker adapter for
[`@joaofnds/flume`](../flume) provides durable, at-least-once event processing
through JetStream streams and per-handler durable consumers.

```ts
import { Flume, JsonCodec, JsonRecord, SystemClock, LoggingProbe } from "@joaofnds/flume";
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
await flume.emit("order.placed", new JsonRecord([["orderId", "ord_123"], ["cents", 4200]]));

try {
  await flume.stop();
} finally {
  await broker.close();
}
```

## Install

```
bun add @joaofnds/flume @joaofnds/flume-nats @nats-io/transport-node@3.4.0 @nats-io/jetstream@3.4.0
```

`@nats-io/transport-node` and `@nats-io/jetstream` are peer dependencies. The
adapter uses durable metadata, which requires NATS Server 2.10 or later.
The package bundles a private copy of the 3.4.0 TCP protocol and driver. This
release of the SDK selects transport through a module-wide factory. The private
copy makes an interrupted CONNECT handshake finish on socket closure. It
lets a Flume connection own its sockets and DNS requests while applications
continue using their own TCP and WebSocket clients. SDK errors keep their
public constructors. Native wire debugging exposes authenticated protocol frames and
is refused. Supply a broker probe for connection and delivery diagnostics. Bundled license texts ship under `dist/licenses`.

## How it maps onto JetStream

- **Live and parking have separate streams within each generation.** Set
  `generation` on publishers and consumers to select their shared topology.
  The default is `v2`. An operation opens its live or parking stream on first use.
- **Subjects and durables encode each address component.** The direct broker
  port can address `order.*` literally. The Flume facade rejects wildcard and
  reserved syntax on publish. Competing consumers share a durable
  for the same topic, namespace, and subscription. Broadcast consumers include
  their `instanceId` in both the durable and parking addresses so each instance
  has its own delivery and parking history. Set a stable `instanceId` to
  resume a broadcast durable after restart. The default generates a fresh UUID
  per broker.
- **Replica settings agree before binding.** A conflicting durable filter,
  acknowledgement policy, `ackWait`, `maxAttempts`, redelivery configuration,
  or start policy rejects with `InvalidFlumeConfigurationError`.
- **Address and frame limits apply before publishing.** Resolved JetStream
  names and subjects may use up to 255 bytes. The adapter checks the frame
  bytes on publish and delivery, with limits of 64 KiB live and 80 KiB parking.
  The stream setup below uses the server's storage and capacity defaults.
- **Delivery count** comes from JetStream's `deliveryCount` (1 on the first delivery,
  broker-tracked on redelivery). `nack()` maps to `nak()`. `ack()` uses JetStream’s
  confirmed acknowledgement, `ackAck()`. `max_deliver` is unlimited, because the core `Worker` owns the dead-letter
  decision and acks to stop redelivery.

## What a resolved call means

`publish()`, and so `emit`, resolves only after the expected stream acknowledges
that it has stored the message. How long it survives a server crash depends on the stream's
storage and replication. A rejected call carries a `PublishOutcomeError`. Its
`outcome` is `refused` if the adapter stopped before submitting the publish,
`rejected` for a verified broker refusal such as reject-new capacity or an
expected-stream mismatch, and `unknown` when the broker may have stored it.
Flume’s facade includes the logical event ID on an ambiguous result. Retry
from the host outbox with that ID. Each successful attempt adds a fresh record,
so a consumer can receive the same logical ID twice.

`ack()` resolves after the broker confirms settlement. Repeated calls for one
delivery share the first result. A missing confirmation raises
`SettlementUnconfirmedError`. The broker can already have applied an ack whose
reply was lost, or it can redeliver a record whose ack never reached it.
`nack()` submits a negative acknowledgement on the delivery's original connection.
A resolved NAK reports local submission. Each delivery caches the first promise
for each method separately. Calling the same method again returns its original
result, including after stop. A first call made after the delivery's socket
has been replaced or its consumer stopped rejects with `SettlementUnconfirmedError`.

The default `transport.publish` window admits up to 64 operations or 2 MiB
with a 5 s deadline from admission. The byte limit covers core staging, the
adapter snapshot and the framed socket write. `transport.settlement` reserves
16 operations with a separate 5 s command deadline. Set `maxCount`,
`maxBytes` (publish only) or `timeoutMs` to tune a field. Publish accepts
1–128 operations and 64 KiB–4 MiB. Settlement accepts 1–32 operations.
Both deadlines accept 100–10,000 ms. A caller deadline can expire while its
frame still occupies the connection. Credits return after the underlying
request ends and the socket releases its writes. For an unconfirmed request,
Flume also waits for a subsequent same-connection PONG or physical discard.

A one-field override inherits the other admission limits. Inspect the immutable
`broker.transportSettings` before connecting to see each value, unit and source.

```ts
const broker = new NatsStreamsBroker({
  nats: { servers: "nats://localhost:4222" },
  transport: { publish: { maxCount: 32 } },
});
broker.transportSettings.publish.maxCount; // { value: 32, unit: "operations", source: "override" }
broker.transportSettings.settlement.timeoutMs; // { value: 5000, unit: "ms", source: "default" }
```

## Connection loss

Overlapping `connect()` calls share a single dial. Overlapping `close()` calls
share the same shutdown. The initial connection timeout includes DNS, TCP and
TLS. Closing cancels the dial, destroys open sockets, and waits up to the
smaller of the configured native and settlement deadlines. If an OS resolver
is still running, close rejects at that deadline. The broker retains ownership
until resolution finishes and refuses another dial during that interval. Native
reconnect also bounds hostname resolution per selected server. A still-running
lookup prevents another resolver request or a managed replacement socket from
starting on that broker.
Flume requires `waitOnFirstConnect: false`. Native reconnect settings apply once a connection has been established.

The adapter retries a transient disconnect without limit by default
(`maxReconnectAttempts: -1`). A consumer can resume when the server returns
with its stream and durable intact. During an outage the broker probe reports
`consumerStalled` with reason `connection_lost` after two idle-heartbeat
intervals and again each interval until the consumer sees server activity.
A confirmed missing durable ends that subscription with `missing-topology`.
The native driver measures each server's cooldown from its previous dial. A
server whose cooldown has elapsed, or one it has never dialed, is immediately
eligible. The default wait is 2,000 ms plus a uniform integer from 0 to 1,000 ms,
or 0 to 2,000 ms when the native `tls` option is set. One server selection can
try multiple resolved addresses. A finite `maxReconnectAttempts` accepts 1–20
failed selections per server. `reconnectTimeWait` accepts 250–30,000 ms and each
jitter ceiling accepts 1–5,000 ms. A synchronous `reconnectDelayHandler` can replace those three
timing settings, returning a nominal 250–35,000 ms. Each evaluation samples
within 20% of that delay, clamped to 250–35,000 ms. Invalid callback results
end the native episode.
With a finite native reconnect budget, the client closes once that budget runs out. By default the broker and its affected subscriptions then report a terminal outcome. Set `managedReplacement: {}` to have Flume open one replacement connection for the broker and rebind compatible subscriptions after transient exhaustion.

```ts
new NatsStreamsBroker({
  nats: { servers, maxReconnectAttempts: 3 },
  managedReplacement: { attemptTimeoutMs: 2500 },
});
```

One broker can start five managed replacements per rolling minute, one at a time. The default episode lasts up to 60 seconds and each attempt gets up to five seconds. The nominal delay starts at one second and doubles up to 100 seconds. Flume samples between half and all of that delay before each attempt. A synchronous `managedReplacement.backoff` callback can supply another nominal delay. Returning `undefined` inherits the curve. Failure diagnostics contain the error name and message. Each prepared
subscription is checked against its existing stream and durable. A missing
resource or incompatible acknowledgement policy terminates the affected
subscription while compatible siblings resume. A prepared handle waits for
rebinding before its pending activation completes.

`idleHeartbeat` sets that interval in milliseconds, defaulting to 15,000, so an outage
is first reported after 30 seconds by default. It accepts whole milliseconds from 500
through 30,000. Pull requests expire after twice the heartbeat interval.
Smaller intervals shorten detection time and increase heartbeat and pull traffic.

A publish during a known disconnect is refused before entering the native
client queue. A publish already in flight can reach the stream before or after
the caller observes a timeout.

## Stream loss

When JetStream reports that an active subscription's durable or stream is missing,
the handle's `lifetime.terminal` resolves with `reason: "missing-topology"` and
`scope: "subscription"`. Its consumer ends even if a handler is still running.
Other subscriptions whose durables survive can continue. A reconnect to an intact durable retains its position. Reconcile lost positions before restarting the worker. Binding a fresh worker can create the missing durable, and the default start policy skips messages already in the stream.

On first use a newly connected broker can create a missing stream. Once a
stream has been bound, a publish to a missing route is rejected. Restore the
stream and its positions before resuming traffic.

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
keep their JetStream PubAck. Concurrent submissions share a socket write callback when the socket retains
bytes. Timed-out requests can share a subsequent protocol PING. Confirmed settlement adds a broker
round trip.

## Capabilities

It passes the `@joaofnds/flume-tck` broker contract for `redelivery`,
`startFromBeginning`, and `broadcast`. Dead-letter **redrive** is not yet implemented
(`redrive: false`); dead-lettering itself works (the Worker publishes to a dead subject
and acks), only the replay utility is pending.

## License

Apache-2.0. See [LICENSE](LICENSE).
