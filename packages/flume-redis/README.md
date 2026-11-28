# @joaofnds/flume-redis

Redis Streams broker adapter for [Flume](../flume). Producers append to provisioned streams and workers consume through durable Redis groups. Provisioning, publication, settlement and maintenance use native Redis commands.

## Provision a generation

The operator and application share a declarative manifest. A competing member has one group shared by all replicas. Give each broadcast member its own stable `instanceId`.

```ts
import { TopologyManifest } from "@joaofnds/flume";

const manifest = new TopologyManifest({
  generation: "billing-v1",
  topics: [{
    name: "order.placed",
    subscriptions: [{ namespace: "billing", name: "charge-card", startFrom: "new" }],
  }],
});
```

In the administrative process, create a private journal directory once. Subsequent invocations reopen that directory with `DeploymentJournal.open`. Its authority identifies this deployment, including across process restarts. Supply a dedicated RESP2 admin connection and transfer the confirmed registration to application processes through trusted deployment configuration.

```ts
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { RedisTopologyOperator } from "@joaofnds/flume-redis/operator";
import { createClient } from "redis";

const journal = DeploymentJournal.create("/var/lib/flume/billing", "billing");
const admin = createClient({ url: process.env.REDIS_ADMIN_URL, RESP: 2 });
await admin.connect();
try {
  const operator = new RedisTopologyOperator(journal, admin, manifest);
  const registration = await operator.provision();
  await saveDeploymentConfiguration({ registration });
} finally {
  await admin.close();
}
```

`provisionRoutes()` establishes empty live and parking streams. `enroll(member)` records a concrete Redis ID before group creation. For `new`, this is the observed stream tail. For `beginning`, the first read includes the earliest entry retained at enrollment. An interrupted enrollment resumes at the saved ID. A previously confirmed but missing group requires operator intervention. Confirmed groups retain their pending entries and unread position on repeat startup.

## Run a worker

Use the deployment's manifest and registration with the worker's restricted Redis credentials. Each writer connection checks the native generation seal and declared routes before accepting work. A reader verifies its registration, start policy and native group before pulling.

```ts
import { Flume, JsonCodec, JsonRecord, SystemClock, LoggingProbe } from "@joaofnds/flume";
import { RedisStreamsBroker } from "@joaofnds/flume-redis";

const { registration } = await loadDeploymentConfiguration();
const broker = new RedisStreamsBroker({
  manifest,
  registration,
  redis: { url: process.env.REDIS_RUNTIME_URL },
});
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
a handler is busy, a read-only health check inspects that group with a one-entry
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

The adapter uses the Redis 6.3.1 peer for native queue and socket retirement. The package uses Flume core and measures fresh delivery throughput.

## Reader recovery

The Redis client reconnects an existing reader first. After its native attempts end with a transient failure, Flume can replace the reader and bind its existing group. One subscription can start five replacements per rolling minute. Readers share ten starts per minute and two concurrent attempts per broker. A missing group requires operator action.

A reader deadline revokes the read socket and its outstanding deliveries before the host's recovery policy runs. Replacement waits for the predecessor socket to close and its running handlers to return. A stuck handler can exhaust the episode. A replacement first reads the named consumer's own pending entries and retrieves their native delivery counts, including entries too recent for ordinary reclaim. Other consumers keep their pending entries under the configured idle threshold.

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
  manifest, registration,
  redis: { url },
  managedReplacement: { attemptTimeoutMs: 2500 },
});
```

A synchronous `backoff({ attempt, owner, failure })` callback can return a nominal delay in milliseconds. Returning `undefined` selects the default curve. The same jitter, time, rate and concurrency limits apply. A thrown error, a promise or an invalid delay selects the default curve and can be observed via `onBackoffFallback`.

## Options

```ts
new RedisStreamsBroker({
  manifest, registration,
  redis: { url: "redis://localhost:6379" },
  consumerName: "billing-worker-1", // identity within a competing group (defaults to a fresh UUID)
  instanceId: "billing-worker-1",   // optional when the subscription supplies its stable member ID
  readTimeout: 5000,                // maximum blocking read in milliseconds
  readCount: 10,                    // native page limit, 1 through 512
  transport: {
    publish: { maxCount: 64, maxBytes: 2 * 1024 * 1024, timeoutMs: 5000 },
    settlement: { maxCount: 16, timeoutMs: 5000 },
  },
  reclaim: {
    interval: 1000,                 // sweep interval, 250 through 5000 ms
    minIdleTime: 30000,             // native lease, 15000 through 120000 ms
    staggerMs: 250,                 // random extra delay, 0 through min(250, interval) ms
  },
  healthCheckInterval: 10000,       // interval in ms between held-group checks
});
```

Redis counts idle time from the last delivery or claim. A handler's processing time counts toward that interval. Each reader scans one pending page when its sweep is due and advances its cursor. With free slots, an eligible scan and a fresh read both get a turn within two read or claim attempts. Reading the entire pending list can take several sweeps. The deprecated `reclaim.throughputThreshold` is accepted for compatibility. Fresh traffic always leaves the next eligible scan a turn.

To use a 42-second lease, pass `{ minIdleTime: 42000 }` as the fourth argument to `RedisTopologyOperator` and as the broker's `reclaim` option. The default interval and stagger still apply. An explicit subscription `execution.leaseMs` must match the registered idle time. Redis refuses handler retry delay fields and custom per-message backoff hooks with `UnsupportedRetryDelayError`.

A replica reserves up to four execution slots per subscription by default. Configure `execution.slots` on the manifest member to choose 1 through 16. Each native read or claim is limited to the smaller of its page size and the free slots. Every requested slot reserves 64 KiB for a live frame. This byte bound depends on restricting Redis stream writes to bounded producers.

Competing jobs default to a 10-second handler deadline and service events to 3 seconds. The native lease must cover the handler deadline, the configured settlement deadline, a five-second scheduling margin and time for the read to return. The adapter shortens a blocking read to leave that headroom and to give the next pending scan a turn. Returning or throwing from the handler releases its slot. A handler that ignores its abort signal keeps the slot charged across reader or worker replacement. Colocated independent replicas can each supply their own long-lived `DeliveryAdmission` through the broker's `admission` option. The default owner is shared by brokers using the same loaded Flume package.

If every slot for a subscription is held by a handler that keeps running after cancellation, its health reports `stalled`. When one of those handlers returns, the subscription can accept work in that slot again. Other subscriptions retain their own slots.

Counts 1 through 5 are eligible for handler invocation by default. Redis can count a claim before the application invokes a handler. Higher counts go to parking. An expired or replaced attempt cannot start settlement. A write already sent can still have an unknown outcome.

In one run against a healthy local Redis 8.10.3 primary with default job and reclaim settings, confirmed parking took **153.956 seconds** from the first handler failure. The five failures occurred at 0, 30.593, 61.636, 92.264 and 123.003 seconds. Delivery 6 parked the record and left the original group with zero pending entries. Sweep timing and competing work affect elapsed time. Run `bun run nx qualify:delivery-budget @joaofnds/flume-redis` to measure it on your system.

Invalid numeric options fail during construction. A positive `readTimeout` bounds
`XREADGROUP BLOCK` and leaves 5000 ms within the JavaScript timer range for the
read deadline. `healthCheckInterval` also fits that timer range.

`redis.socket.socketTimeout` is optional. A connection that receives nothing for that
long is closed, and `@redis/client`'s default reconnect strategy does not reconnect after
a socket timeout. When you set one, the broker sends a `PING` on each connection every
half `socketTimeout`, replacing any `pingInterval` you passed, so an idle connection stays
open. An idle read connection otherwise hears from the server only once per
`readTimeout`, so a `socketTimeout` must be an integer from twice `readTimeout` up to
2147483647, Node's largest timer, or `InvalidSocketTimeoutError` is thrown at construction.
A `socketTimeout` of 0 arms no timeout in `@redis/client`, so the broker leaves it and your
`pingInterval` as they are.

Each broker gets a fresh UUID for its default Redis consumer name. Overridden competing consumer names must be distinct. On graceful stop, the broker closes the reader and retains the durable group, pending entries and unread position. A returning broadcast member must bind the same declared instance. A new incarnation must fence the old principal before taking over that member.

## Attach a broadcast worker

Give each process incarnation a freshly issued grant for its declared broadcast member. The grant identifies the deployment authority, generation, member parking address, issuance ID and authenticated Redis principal. Transfer it alongside the registration and that principal's credentials. A process can attach its member through the ordinary facade.

In the operator process, construct the issuer with
`redisBroadcastGrantOperator(journal, admin, manifest, registration, credentialFence)`
from `@joaofnds/flume-redis/operator`. Call
`issuer.issue(member, freshPrincipal, journal.status().revision)`. The
deployment-specific fence inventories the eligible endpoints, withdraws the
previous principal and verifies its retirement, including existing
connections. On first issuance it verifies exclusive control of the member.
After an interruption, reopen the journal and repeat the request with its
original revision. The operator uses the saved issuance ID.

```ts
const broker = new RedisStreamsBroker({
  manifest, registration, broadcastGrants: [grant],
  redis: { url: process.env.REDIS_RUNTIME_URL },
});
await broker.connect();
// Construct Flume with this broker and the member's namespace.
flume.on(member, handler);
await flume.start();
```

The operator gives each incarnation `ACL WHOAMI` and a dedicated ACL selector granting `SETNX` on its one claim key. The broker spends that claim before opening a reader and verifies the saved nonce on reconnect. A lost claim reply or a restarted process needs a new issuance. Graceful shutdown retains the original claim, pending entries and unread position. Before issuing the successor, revoke the previous principal and retire its connections and outstanding administration on every endpoint eligible to serve the generation. An asynchronous replica must remain isolated until its grant history and fences have been checked. Each claim governs attachment by the managed adapter. Processes with raw stream permissions share the trust boundary of the underlying stream.

## Redis addresses and permissions

The manifest generation scopes streams, groups, enrollment records, parking and redrive receipts. Topic, namespace, subscription and broadcast member names are independently encoded. Use `streamFor(topic, manifest.generation)` to inspect a live or parking address. The live frame limit is 64 KiB and the parking limit is 80 KiB.

Provision the runtime role with generation-scoped read access to the registration keys (`GET`), route type (`TYPE`), and groups (`XINFO GROUPS`). Delivery uses `XREADGROUP`, `XAUTOCLAIM`, `XPENDING` and `XACK`. Grant `XADD` only for declared live and parking streams. Saturation sampling adds `XLEN`. Redrive also needs `XRANGE` and receipt-scoped `SISMEMBER`/`SADD`. Keep `XGROUP`, `XTRIM`, key deletion, policy changes and ACL administration on the operator connection. Administrative updates use `WATCH`, `MULTI` and `EXEC`. Redis authorizes stream keys across groups, so workers sharing a key must belong to one trust domain.

Only the operator trims live history. On Redis 8.2 or later it checks every declared group's original enrollment, last-delivered ID and oldest pending entry, then intersects the settled prefix with independent handling or parking evidence. An absent group, uncertain evidence or a pending gap pins the affected range. Each call selects up to 64 entries and observes at most 65 live frames. A changed membership revision invalidates the native transaction. The final command uses an explicit exclusive ID and Redis's `ACKED` guard. A retry keeps that same cutoff. Parking records stay available for redrive.

### Retire an idle consumer

After committing a successor generation, call
`RedisRetirementOperator.retireConsumer(member, consumerName, successor, expectedRevision)`
from `@joaofnds/flume-redis/operator`. Supply the shared deployment journal,
its cutover, the retired manifest and registration, and a dedicated RESP2
controller connection for every registered ingress. Name the writable endpoint
in `{writer, endpoints}`. The controller must have exclusive authority over
ACLs and retired-generation mutations. Each endpoint must use that controller
identity and have at most 256 ACL users.

The operator verifies the physical fence, coverage and native membership, then
checks that every other principal lacks read and claim permission for the
retired stream. Redis stream watches allow a concurrent `XREADGROUP` to
complete. Revoked reader access is therefore required through deletion.
A consumer-scoped `XPENDING` reads at most one entry. A pending entry returns
`{state: "retained", pending: id}`. An uncertain observation or changed
membership refuses deletion. A confirmed empty consumer returns
`{state: "absent"}` after `XGROUP DELCONSUMER`. This operation preserves the
group, its unread position, and pending entries owned by other consumers.

Use an asynchronous evidence provider that leaves the event loop responsive. It receives an `AbortSignal` as its second argument. Set `evidence.timeoutMs` to override the 5000 ms budget shared by all host lookups in a single operation, including revalidation. A deadline aborts the signal and releases the journal writer. A still-pending host promise retains a separate deployment-wide read permit. An overlapping lookup receives `SettlementEvidenceReadError` with reason `busy`. The timed-out caller receives reason `timeout`. Settle the host promise after its I/O retires. Use cancellation and a service-side deadline so a remote query also terminates when its operator process exits. A late reply cannot authorize deletion.

## Control storage pressure

Use a dedicated capacity domain with finite `maxmemory`, `noeviction`, a persistent ACL file, and an inventory of every administrator and runtime principal. The operator samples `INFO memory` and pauses live `XADD` at 75% of configured memory by updating and saving the declared role selectors. Existing writers see the same server-side refusal as newly connected writers. Settlement, reclaim, parking, grant claims and redrive receipts retain their permissions. Resume after authorized trimming has restored headroom and the operator has verified the roles.

Sampling leaves an interval in which additional pushes can reach the hard Redis limit. At that limit a parking write can also receive `OOM`. A failed parking attempt leaves the original pending for retry. Redis memory used for eviction accounting, RSS, persistence files and replication buffers are separate capacity measurements. A replica can continue applying the primary’s replication stream while its local live-write permissions are closed.

Run `RedisPressureOperator` from an administrative process independent of the workers. Give it the registered journal and receipt and the full inventory of the primary and its promotable replicas. Each inventory entry pins the expected Redis run ID, role, memory ceiling, administrators, and each runtime principal's allowed live and parking topics. Pass a string in `runtimeUsers` only when the principal owns all declared streams. A scoped writer uses `{ principal, live, parking }`, including `live: []` for a parking-only principal.

Call `sample(journal.status().revision)` on the deployment's polling interval. It verifies peer addresses, replication lineage and native roles. A crossing on any node pauses live writes across the inventory and persists the ACL file on each node. After an operator process restart, reopen the journal with the same verified inventory. `resume(journal.status().revision)` checks every node's headroom and requires a positive trim receipt for this generation newer than the pause. If a resume fails to persist the ACL on any node, the operator restores the fleet pause and reports the error. A rollback that still needs work remains pending in the journal.

For each inventory entry, use a dedicated `new RedisPressureConnection(runId, { url, username, password })` from `@joaofnds/flume-redis/operator`. Supply one direct endpoint per Redis process. A gateway that can change backends on the same open socket cannot satisfy the identity check. First use checks the native run ID on the command socket. The connection admits 16 requests and bounds each call, including the first handshake, by `timeoutMs` (5000 ms by default, configurable from 100 to 10000 ms). Dispose of a failed connection. A new connection to the enrolled run ID can reconcile a pending action. A replacement process needs a new generation.

The first pressure action binds the generation to its run IDs and roles. The qualified fleet comprises one primary and up to 63 promotable replicas. Following a restart or role change, keep application ingress under the deployment fence. Provision and enroll a fresh generation with its actual inventory and run its first pressure sample under that fence.

### Retire an interrupted pressure action

A journal with a pending pressure action blocks generation cutover. If its original process has disappeared, reopen the original journal and read `journal.status().pending`. Pass that operation’s exact ID, manifest, registered receipt and original reclaim settings to the recovery function.

```ts
import { retirePendingRedisPressure } from "@joaofnds/flume-redis/operator";

const retired = await retirePendingRedisPressure(
  journal, manifest, registration, pending.operationId, retirementFence, reclaim,
);
```

Implement `RedisPressureRetirementFence` with an infrastructure identity outside the pressure controller’s credentials. All controllers sharing this authority and journal must use the same qualified artifact. Its read-only witness must authenticate the active authority, generation and complete eligible fleet independently of the proposed inventory. Include every original run ID and every currently eligible replacement or promoted node, up to 128 distinct process identities after a complete substitution. Keep a durable record of physical exclusion for each unavailable original.

The infrastructure owner compares the independent witness version and atomically reserves that authority and inventory for the exact incident. On every subsequent observation it returns the held operation ID, reservation token and original inventory reference. While that hold is active, prevent topology changes and admissions. Make each withdrawal conditional on the same hold. Revoke and persist application and old administrative access at every eligible endpoint, terminate already admitted clients, and account for buffered commands. Return separate durable evidence references for ingress closure and command retirement, both bound to the operation, token and exact run IDs. Set a finite service-side deadline on read-only evidence calls and honor their abort signals.

A successful retirement records the original pause or resume outcome as `"unknown"`. Reopening that receipt performs no further withdrawal. Missing proof leaves the same incident pending. When the normal generation cutover takes over, transfer the independent hold atomically to its exact journaled operation, preserve the predecessor fence, and verify effects and parking before admitting the successor.

Run `bun run nx qualify:pressure @joaofnds/flume-redis` against a local Docker Unix socket to exercise both boundaries. The qualification starts an isolated 8 MiB noeviction Redis with append-only persistence, two independent producers, pending and unread groups, and a 50 ms sampling interval. Separate primary and replica runs cross each threshold with zero application connections. Reloading each node’s saved ACL verifies both the pause and per-principal resume. The qualification removes its Docker resources and temporary journals on exit.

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
  manifest, registration,
  redis: { url: "redis://localhost:6379" },
  transport: { publish: { maxCount: 32 } },
});
broker.transportSettings.publish.maxCount; // { value: 32, unit: "operations", source: "override" }
broker.transportSettings.settlement.timeoutMs; // { value: 5000, unit: "ms", source: "default" }
```

Repeated `ack()` calls on one delivery share a result. Immediately before a batched `XACK`, the reader rechecks each entry's lease and connections. Expired entries receive `SettlementUnconfirmedError` and healthy siblings proceed. A full Redis count confirms every submitted group entry. A zero or partial count, or a lost reply, leaves every submitted entry unconfirmed.

An attempt pins its reader, publisher and control sockets. Replacement or lease expiry prevents a new acknowledgement or parking write from that attempt. Redis `XACK` names the stream, group and IDs. Attribution to the current attempt depends on the registered group lease and on every participant respecting it. An acknowledgement submitted before expiry can reach Redis after a peer reclaims the same entry and clear that peer's pending position. A full reply confirms group settlement, including in that race. A lost reply leaves the result unknown. Handlers should make observable effects idempotent under duplicate deliveries.

On reclaim, an absent pending row, a different owner or an invalid delivery count suppresses that entry. The adapter reports its stream, group and ID through `BrokerProbe.deliveryIssue`. A late record reports `admission-refused` before dispatch. A rejecting delivery callback reports `dispatch-failed`. The same observation identifies pending entries removed by external trimming and oversized foreign entries retained in the stream. Bounded native records with one `payload` may carry ancillary fields. When the payload field is missing or duplicated, quarantine preserves the original binary field names, values, order and duplicates. Each field name and value starts with a four-byte unsigned big-endian byte length. Normal redrive skips quarantined records.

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
