# @joaofnds/flume-redis

Redis Streams broker adapter for [Flume](../flume). Producers append to provisioned streams and workers consume through durable Redis groups. Provisioning, publication, settlement and maintenance use native Redis commands.

## Run the local quickstart

From a clean checkout on a machine with the repository's Bun version, Node and a local Docker daemon with Compose, run:

```sh
bun install --frozen-lockfile
FLUME_WORKLOAD_PROFILE=replicated bun run nx run @joaofnds/flume-bench:qualify:packed-quickstart --skip-nx-cache
```

The fixture creates a Redis primary and replica, generates operator and restricted application credentials, and installs the packed libraries into an empty consumer project. Watch the JSON rows for `adapter: "redis"`. The job example reports one effect and one parked delivery. The event example reports two of each, one per subscription. The fixture cleans up its brokers, credentials and data when it exits. [Runnable worker](../flume-bench/examples/packed-quickstart.cjs) · [One-field tuning](../flume-bench/examples/packed-tuning.cjs)

## Provision a generation

The operator and application share a declarative manifest. A competing member has one group shared by all replicas. Give each broadcast member its own stable `instanceId`.

```ts
import { TopologyManifest } from "@joaofnds/flume";

const declaration = {
  generation: "billing-v1",
  topics: [{
    name: "order.placed",
    subscriptions: [{ namespace: "billing", name: "charge-card", startFrom: "new" }],
  }],
} as const;
const manifest = new TopologyManifest(declaration);
```

In the administrative process, create a private journal directory once. Subsequent invocations reopen that directory with `DeploymentJournal.open`. Its authority identifies this deployment, including across process restarts. Supply a dedicated RESP2 admin connection to the primary as `default` with the `requirepass` secret, from which replication carries the generation's keys to each replica, and transfer the confirmed registration to application processes through trusted deployment configuration.

<!-- snippet
import { TopologyManifest } from "@joaofnds/flume";

declare const declaration: unknown;
declare const manifest: TopologyManifest;
-->
```ts
import { writeFile } from "node:fs/promises";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { RedisTopologyOperator } from "@joaofnds/flume-redis/operator";
import { createClient } from "redis";

const journal = DeploymentJournal.create("./billing-journal", "billing");
const admin = createClient({ url: process.env.REDIS_ADMIN_URL, RESP: 2 });
await admin.connect();
try {
  const operator = new RedisTopologyOperator(journal, admin, manifest);
  const registration = await operator.provision();
  await writeFile("billing-registration.json", JSON.stringify({ declaration, registration }), { mode: 0o600 });
} finally {
  await admin.close();
}
```

`provision()` runs `provisionRoutes()` and then `enroll(member)` for each declared member, so the operator calls only `provision()`. `RedisTopologyOperator` takes reclaim settings as an optional fourth argument. Keep any you pass with the provisioning script, because every later `provision()` call, recovery's included, must pass the same ones. `provisionRoutes()` establishes empty live and parking streams. `enroll(member)` records a concrete Redis ID before group creation. For `new`, this is the observed stream tail. For `beginning`, the first read includes the earliest entry retained at enrollment. An interrupted enrollment resumes at the saved ID. A previously confirmed but missing group requires operator intervention. Confirmed groups retain their pending entries and unread position on repeat startup.

## Run a worker

Copy the operator-written `billing-registration.json` to the worker as read-only configuration. Set `REDIS_ADMIN_URL` only in the operator process and `REDIS_RUNTIME_URL` in the worker to the primary with the worker's restricted user, such as `redis://billing-worker:<password>@primary:6379`. Use the deployment's manifest and registration with the worker's restricted Redis credentials. Each writer connection checks the native generation seal and declared routes before accepting work. A reader verifies its registration, start policy and native group before pulling.

<!-- snippet
declare function chargeCardOnce(producer: string, eventId: string, payload: unknown): Promise<void>;
-->
```ts
import { readFile } from "node:fs/promises";
import { Flume, JsonCodec, SystemClock, LoggingProbe, Topic, TopologyManifest } from "@joaofnds/flume";
import { LoggingBrokerProbe, RedisStreamsBroker } from "@joaofnds/flume-redis";

const { declaration, registration } = JSON.parse(await readFile("billing-registration.json", "utf8"));
const manifest = new TopologyManifest(declaration);
const broker = new RedisStreamsBroker({
  manifest,
  registration,
  redis: { url: process.env.REDIS_RUNTIME_URL },
}, new LoggingBrokerProbe());
await broker.connect();

const shutdown = new Promise<void>((resolve) => process.once("SIGTERM", () => resolve()));
const flume = new Flume({
  namespace: "billing",
  broker,
  codec: new JsonCodec(),
  clock: new SystemClock(),
  probe: new LoggingProbe(),
});

const charge = manifest.member(new Topic("order.placed"), { namespace: "billing", name: "charge-card" });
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

Register each handler on its declared member from `manifest.member`. The form `flume.on(topic, name, handler)` registers the member with default settings, so `flume.start()` rejects it with `TopologyMismatchError` when the declaration overrides them, as a service-event member does. `LoggingBrokerProbe` logs the adapter's connection and delivery diagnostics.

`chargeCardOnce` is the application handler. Use the producer and the event ID together as the idempotency key at the payment provider, since two producers can assign the same ID. For effects in a local database, commit the effect and its receipt in one transaction.

The host owns the Redis connection. Call `flume.stop()` to stop that worker and
`broker.close()` when every caller has finished using the shared broker.

## Observing a connection or consumer

Read `broker.lifetime.state` for the shared writer and `handle.lifetime.state` for
the handle returned by `broker.consume()`. A driver reconnect can move a running
consumer to `stalled` and back to `running` on the original group. Each lifetime's
`terminal` promise resolves once. Intentional shutdown yields `stopped`. On a
permanent failure, the outcome carries its `reason`, `scope`, and driver cause.

A lost read socket affects its subscription. A terminal writer affects all
subscriptions sharing that broker. Redis reports a missing group or stream on a
read, which ends the subscription with reason `lost` and a `TopologyLostError`
that carries the driver cause. While
a handler is busy, a read-only health check inspects that group with a one-entry
`XPENDING` query. A handler can still be executing after a terminal outcome.
Its attempt to acknowledge through that closed consumer will reject.

Call `broker.sampleSaturation()` to see whether consumers keep up. For each
running consumer it returns the stream's length as `streamDepth`, the group's
delivered but unsettled entries as `pendingCount`, the entries not yet
delivered to the group as `consumerLag`, and the consumer's fresh deliveries
per second as `throughputPerSecond`. `consumerLag` is `null` when Redis cannot
compute it. A group that no longer exists reports a `pendingCount` of 0 and a
`null` lag. A lag that keeps growing means the subscription is falling behind
its publishers. Each call reads Redis, so sample it on your metrics interval.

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

## Qualified deployment profile

The workload and failover cells run Redis 8.10.3 as a primary and one asynchronous replica, started with these settings. The replica adds `replicaof` and `masterauth`, and workers connect as an ACL user restricted to the generation's keys. Other Redis versions and other persistence or memory settings are not qualified. The memory-pressure suites use smaller memory limits so that they reach the thresholds quickly.

```
appendonly yes
appendfsync always
maxmemory 1gb
maxmemory-policy noeviction
requirepass <secret>
```

With `appendfsync always`, Redis fsyncs the append-only file before it replies to a command that changed data, so the storage's fsync cost is added to every publish, delivery, settlement and parking round trip. The workload cells keep each node's append-only file in memory and add a fixed 1 ms to every fsync, so they measure Redis at that cost whatever the host's disk. The failover cells keep the file on Docker volumes on the host's disk instead. Storage whose fsync usually takes longer than 1 ms is unsupported. The effect of occasional slower fsyncs was not measured.

At 1 ms, Redis has almost no capacity to spare above the reference service-event rate. On an 18-core host with no other load, every steady window passed. While other processes took 8 to 15 of its cores, windows settled 17940 to 19706 of 24000 effects, every later window in the run stayed short, and a backlog drained at about 378 settlements per second, below the 400 per second the reference rate produces. At 2 ms, the steady windows settled a mean of 17113 and failed. The harness adds its 1 ms by keeping a core busy on each Redis node for every fsync, and how much of the drop under load comes from that was not measured. Keep other work off the hosts that run Redis, and measure your own rate on your own storage before you rely on more than the reference rate.

Before you deploy, measure the volume that will hold the append-only file. On Linux, Redis makes that fsync with `fdatasync`, and `fio` times each call. Make an empty directory on the volume, run this command with `DIR` set to it, and remove the directory afterwards, because fio leaves a 16 MiB file in it.

```sh
fio --name=aof --directory="$DIR" --rw=write --bs=4k --size=16m --fdatasync=1 --ioengine=sync
```

The `50.00th` entry under `sync percentiles (usec)` is the median fsync time in microseconds. Run the command at least three times at different moments, because one volume gave medians of 1336 and 498 in two consecutive runs. The storage is unsupported if any run's median is above 1000. The higher percentiles show the occasional slower fsyncs, whose effect was not measured.

Redis's latency monitor cannot show whether storage meets the bound. With `latency-monitor-threshold 1`, `LATENCY HISTORY aof-fsync-always` records only the slowest fsync of each second in whole milliseconds, and on the qualification harness it read 2 to 4 ms.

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

`redis.socket.connectTimeout` bounds each connection from its dial until it is
ready, 5000 ms when unset. The driver applies it only to the dial, so the broker
closes a connection still not ready at that bound with `ReadyDeadlineError`, and
the native reconnect strategy dials again. A peer that accepts and never answers
therefore costs one bound per attempt. A ready connection is never closed by it.

The default nominal delays start at one second, double after each failed start, and cap at 100 seconds. Flume samples between half the nominal delay and its full value before each attempt. Each attempt gets up to five seconds within a 60-second episode. The episode includes time spent retiring the previous reader. A subscription can reach its terminal state while a socket or resolver still holds its place. Override individual fields on `managedReplacement`.

<!-- snippet
import { TopologyManifest } from "@joaofnds/flume";
import { RedisStreamsBroker, RedisTopologyReceipt } from "@joaofnds/flume-redis";

declare const manifest: TopologyManifest;
declare const registration: RedisTopologyReceipt;
declare const url: string;
-->
```ts
new RedisStreamsBroker({
  manifest, registration,
  redis: { url },
  managedReplacement: { attemptTimeoutMs: 2500 },
});
```

A synchronous `backoff({ attempt, owner, failure })` callback can return a nominal delay in milliseconds. Returning `undefined` selects the default curve. The same jitter, time, rate and concurrency limits apply. A thrown error, a promise or an invalid delay selects the default curve and can be observed via `onBackoffFallback`.

## Recover from a primary loss

Redis replicates asynchronously, so a promoted replica can lack publishes the
primary confirmed. Recovering them needs the old primary's append-only file.
Run these steps in order, from the administrative process that holds the
deployment journal. The Redis workload failover suite runs steps 2 to 7 as a
script under load after killing the primary, then the `REPLICAOF` part of
step 8 and the promoted node's users from step 9. It leaves out the
`CLIENT LIST` check of step 1, the volume copy of step 4, the startup settings
change and restarts of step 8, and the new replica's users from step 9, so its
five-minute recovery bound does not include them.

The qualified profile has no configuration file and no `aclfile`, so
`REPLICAOF`, `CONFIG SET` and `ACL SETUSER` change only the running server. A
node that restarts takes the role its startup settings give it and keeps only
the `default` user. Run each command below as `default` with the
`requirepass` secret, as the suite does. These steps cover that profile only.
A deployment with an `aclfile` keeps its users across a restart, and one
controlled by `RedisPressureOperator` needs a fresh generation after a role
change, as [Control storage pressure](#control-storage-pressure) says.

1. Stop every worker and producer that used the failed primary, and check that
   `CLIENT LIST` on the replica shows none of their connections. Keep them
   stopped until the last step.
2. Promote the replica with `REPLICAOF NO ONE`. Until step 8 changes its
   startup settings, a restart makes the promoted node a replica of the old
   primary again, and once the old primary runs it replaces the promoted
   node's data. If the promoted node restarts before step 8, stop, because
   this procedure does not cover that case.
3. Reopen the journal and call `provision()` against the promoted node,
   connected as `default`, with the manifest and reclaim settings the
   deployment was provisioned with, as in the example below. A different
   reclaim setting changes the registered contract and makes the call throw.
   Every receipt is already recorded, so the call writes
   nothing. It verifies the registered routes, parking state and enrollments,
   and throws if any of them is missing. If it throws, stop, because this
   procedure does not cover a node that lacks registered state.
4. Copy the old primary's retained volume and keep the copy aside. Then
   start the old primary on its retained volume. Its startup settings make it a primary that accepts writes, so keep
   every worker and producer stopped. Call `provision()` against it the same
   way, and stop if it throws.
5. Delete the Redis users of the workers and producers on both nodes with
   `ACL DELUSER`, and check that each old credential is refused on both
   nodes. The restarted old primary has already lost those users, so there
   `ACL DELUSER` replies 0.
6. Read the live stream of each declared topic on both nodes in pages, with
   `XRANGE <stream> - + COUNT 1000` and then
   `XRANGE <stream> (<last ID> + COUNT 1000` from the last ID of each page,
   until a page returns fewer than 1000 entries, where `<stream>` is
   `streamFor(new Topic(name), manifest.generation)`, with `streamFor` from
   `@joaofnds/flume-redis` and `Topic` from `@joaofnds/flume`. Read
   the replies as bytes, because a frame is binary and a client that decodes
   it as text changes it. With `redis`, send the commands through
   `client.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })`. The promoted
   stream must be an exact prefix of the old primary's stream, with the same
   IDs and the same bytes in every field. If it is not, stop, because this
   procedure does not cover a promoted replica that holds entries the old
   primary lacks.
7. Append each entry past that prefix to the promoted stream with
   `XADD <stream> <id> <field> <value> ...`, passing the old primary's entry
   ID and each of its fields and values as bytes, in order. Then read both
   streams again and check that they are identical.
8. Set `masterauth` on the old primary to the promoted node's `requirepass`
   secret with `CONFIG SET masterauth`, and make it a replica with
   `REPLICAOF <host> <port>`, using the address at which the old primary
   reaches the promoted node. Wait until
   `INFO replication` on the old primary shows `master_link_status:up`. The
   resynchronization replaces the old primary's data with the promoted
   node's, so from then on the copy from step 4 is the only record of
   anything step 7 did not append, including the old primary's parking
   streams and parking state. Change each node's startup settings to its new
   role, with `masterauth` on the new replica, so that a restart keeps the
   promoted node as the primary. A node reads those settings only when it
   starts, so restart each one, while every worker and producer is still
   stopped. Each node reloads its append-only file and keeps its data, and
   comes back with only the `default` user.
9. Create new users for the workers, producers and replay operators on the
   promoted node with the grants under
   [Redis addresses and permissions](#redis-addresses-and-permissions), and
   create the same users on the new replica so a later promotion finds them.
   Create them again on a node after it restarts. Start the workers and
   producers against the promoted node with those users.

<!-- snippet
import { TopologyManifest } from "@joaofnds/flume";
import { ReclaimOptions } from "@joaofnds/flume-redis";

declare const manifest: TopologyManifest;
declare const reclaim: Partial<ReclaimOptions>;
-->
```ts
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { RedisTopologyOperator } from "@joaofnds/flume-redis/operator";
import { createClient } from "redis";

const journal = DeploymentJournal.open("./billing-journal", "billing");
const promoted = createClient({ url: process.env.PROMOTED_ADMIN_URL, RESP: 2 });
await promoted.connect();
try {
  await new RedisTopologyOperator(journal, promoted, manifest, reclaim).provision();
} finally {
  await promoted.close();
}
```

Consumer groups keep the replica's positions, so entries that the old primary
delivered and settled after replication stopped are delivered again. Handlers
absorb that by committing each effect under its event ID, as the reference
workloads do. The suite repairs the live stream only, whose entries each
carry one `payload` field, and its workload parks nothing, so recovering
parking streams, parking state and member replay streams after a primary loss
is not qualified. If the old primary's append-only file is lost, Redis no
longer holds the confirmed publishes that only that file contained.
Republishing them from a host outbox under their event IDs is not qualified.

A publish that returned outcome `unknown` before the promotion can be among
the entries step 7 appended, or absent from both nodes. Retry it from the host
outbox under its event ID after step 9. Redis can then hold both attempts, and
handlers absorb the second under its event ID. The suite records these
outcomes and does not retry them. Its workload has no broadcast members, so
attaching broadcast members after a primary loss is not qualified. Each one
needs a freshly issued grant for its new principal, as under
[Attach a broadcast worker](#attach-a-broadcast-worker).

## Options

<!-- snippet
import { TopologyManifest } from "@joaofnds/flume";
import { RedisStreamsBroker, RedisTopologyReceipt } from "@joaofnds/flume-redis";

declare const manifest: TopologyManifest;
declare const registration: RedisTopologyReceipt;
-->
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
  healthCheckInterval: 10000,       // interval in ms between held-group checks and delivery-gap audits
});
```

`broker.connect()` must open its publish and settlement sockets and finish their registration checks within `transport.publish.timeoutMs`. Against an unreachable server it rejects by that deadline, and the sockets it opened keep closing after the rejection. Await `broker.close()` before connecting again, because another `connect()` rejects with `BrokerAlreadyConnectedError` until they retire.

`broker.consume()` must bind its subscription within `transport.settlement.timeoutMs`. Against an unreachable server it rejects by that deadline and its reader stops dialing.

Redis counts idle time from the last delivery or claim. A handler's processing time counts toward that interval. Each reader scans one pending page when its sweep is due and advances its cursor. With free slots, an eligible scan and a fresh read both get a turn within two read or claim attempts. Reading the entire pending list can take several sweeps. The deprecated `reclaim.throughputThreshold` is accepted for compatibility. Fresh traffic always leaves the next eligible scan a turn.

To use a 42-second lease, pass `{ minIdleTime: 42000 }` as the fourth argument to `RedisTopologyOperator` and as the broker's `reclaim` option. The default interval and stagger still apply. An explicit subscription `execution.leaseMs` must match the registered idle time. Redis refuses handler retry delay fields and custom per-message backoff hooks with `UnsupportedRetryDelayError`.

A replica reserves up to four execution slots per subscription by default. Configure `execution.slots` on the manifest member to choose 1 through 16. Each native read or claim is limited to the smaller of its page size and the free slots. Every requested slot reserves 64 KiB for a live frame. This byte bound depends on restricting Redis stream writes to bounded producers.

A pending set drains at a rate the sweep bounds. Each subscription's reader claims one page per sweep, at most the smaller of `readCount` and its free slots, so with four free slots, the default 1000 ms interval and the default 0 to 250 ms stagger, a replica recovers about four entries of each subscription every 1.125 seconds. On an Apple M5 Pro under Node 26.13.1, in three runs of the reference jobs workload's four replicas against a local replicated Redis 8.10.3 at a fixed 1 ms fsync and default reclaim settings, 600 entries held by a stopped consumer drained at 14.20 to 14.25 entries per second, and the first settled within 0.6 seconds of the replicas starting. More free slots, up to `readCount`, a shorter interval or a shorter stagger raise that rate. To measure it on your system, run the `reclaim` case of the [workload qualification](../flume-bench/README.md#local-release-qualification) from a clone of this repository.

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

Each broker gets a fresh UUID for its default Redis consumer name. Redis keeps a consumer in its group after its broker closes, so each broker that reads under the default name leaves one idle consumer in every group it read. Nothing removes those consumers while their generation is live. Each idle consumer under a default name held 199 bytes of Redis memory on Redis 8.10.3, so 10,000 broker starts in one generation hold about 2 MB per group. After the generation is retired, an operator removes each one by name, as described under [Retire an idle consumer](#retire-an-idle-consumer), and `XINFO CONSUMERS` lists a group's consumer names. Overridden competing consumer names must be distinct. On graceful stop, the broker closes the reader and retains the durable group, pending entries and unread position. A returning broadcast member must bind the same declared instance. A new incarnation must fence the old principal before taking over that member.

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

<!-- snippet
import { BroadcastGrant, EventHandler, Flume, ManifestSubscription, TopologyManifest } from "@joaofnds/flume";
import { RedisStreamsBroker, RedisTopologyReceipt } from "@joaofnds/flume-redis";

declare const manifest: TopologyManifest;
declare const registration: RedisTopologyReceipt;
declare const grant: BroadcastGrant;
declare const flume: Flume;
declare const member: ManifestSubscription;
declare const handler: EventHandler;
-->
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

## Delivery gaps

Every subscription checks its live stream and its member replay stream when
`consume()` attaches it. Before `consume()` resolves, it reports
`BrokerProbe.deliveryGap` for each stream that lost entries its group had not
read, for example through a publisher's `XADD` with `MAXLEN` or `MINID` (see
[Redis addresses and permissions](#redis-addresses-and-permissions)), an
operator's `XTRIM` or an `XDEL`. One `MULTI` of `XINFO STREAM` and
`XINFO GROUPS` on the subscription's reader reads the stream's counters and the
group's position together, because a peer reading between two separate replies
would make the check count entries the peer received. When the counters cannot
settle the count, the check reads the unread range once with `XRANGE`.

The same check reports each pending entry Redis no longer holds as
`BrokerProbe.deliveryIssue` with reason `trimmed-pending`. It sends
`XAUTOCLAIM` with `JUSTID` and an idle time no entry can reach, for at most ten
pages of 100, so Redis drops those entries from the group's pending list and
claims nothing. The read loop's reclaim scan reports any past those pages.

A broadcast member also audits its group's read counter with `XINFO GROUPS` at
each `healthCheckInterval` and once more when it stops gracefully, counting
from where the check at `consume()` left the group. When the counter advanced
past entries the member did not receive, it lists the group's pending entries
with `XPENDING`, because a lost read reply leaves entries pending rather than
missing. Each audit reads one `XINFO GROUPS` reply, which lists every group on
the stream, and pages through `XPENDING` only when the counter ran ahead of
what the member received. The worker ACL grants every command these checks
send.

The report names the `stream` and `group` and the window `(after, through]`.
At `consume()` the window starts at the group's last-delivered ID and ends at
the last removed position. For an audit it lies between the last-delivered IDs
of two audits. `missed` is the number of entries in that window the group never
delivered, or for an audit the number the group read past that the member
neither received nor holds pending. It is `"unknown"` in these cases:

- Redis has no read counter for the group. `XGROUP SETID` without `ENTRIESREAD`
  clears it, and a member replay group starts without one. Enrollment seeds it
  only where the stream's history proves the count, so a group enrolled with
  more than 256 entries above its start position, or with entries deleted above
  it, has none. Neither does a group an earlier version of this package
  created. Redis restores the counter when the group reads the stream's newest
  entry, or the first entry still in the stream while no entry after it was
  removed with `XDEL`.
- At `consume()`, the check had to read the group's unread range and found
  more than 256 entries in it.
- The member received more than 100,000 entries between two audits, because it
  stops tracking them past that limit. At the default 10-second interval that
  is about 10,000 entries per second, so lower `healthCheckInterval` for a
  faster broadcast member.
- The counts disagree, for example because the member received or holds
  pending more entries than the counter read.

`LoggingBrokerProbe` logs the report as `flume.broker.delivery_gap` at `error`.

The checks have these limits:

- Competing groups and replay routes are checked only when `consume()` attaches
  them. A removal is reported only when no process of the group read past it
  before that, so a gap a running competing group crosses is never reported.
- Several processes attaching at once each report the same window.
- While Redis has no read counter for the group, a removal of every entry the
  group read is reported as `"unknown"` at `consume()`, even when it removed
  nothing unread, unless it emptied the stream or the first remaining entry
  directly follows the group's last-delivered ID. Generated IDs do so only
  when both entries were added in the same millisecond.
- A beginning member enrolled after an external `XDEL` above its frontier
  reports one `"unknown"` window when it first attaches.
- A process that crashes reports nothing for the window since its last
  completed audit. That window is one `healthCheckInterval` while audits
  succeed and grows with each failed or skipped one. A failed stop audit
  reports `healthCheckFailed` at `warn`.
- While Redis has no read counter for the group, each audit in which the
  group's last-delivered ID advanced reports `"unknown"` again, until Redis
  restores the counter.
- Between audits, an `XDEL` of an unread entry makes the count unknown or leaves
  it exact, depending on timing, and either report is true. Flume sends no
  `XDEL`.
- `XCLAIM` with `LASTID`, which the worker ACL grants, can move the group past
  unread entries without a report, at `consume()` or in an audit.
- An audit's count assumes the member is its group's only reader. A second
  reader's deliveries are reported as missed or hide a gap, which is one reason
  a new incarnation fences the previous principal before it attaches.

## Redis addresses and permissions

The manifest generation scopes live streams, parking streams, member replay streams, consumer groups and parking decisions. Topic, namespace, subscription and broadcast member names are independently encoded. Use `streamFor(topic, manifest.generation)` to inspect a live or parking address. To check a member's settlement as an administrator, read `XINFO GROUPS` on `addresses.stream(member.topic)` and find the row named `addresses.group(member, instanceId)`, where `addresses` is `new RedisAddresses(manifest.generation)` and `instanceId` is a broadcast member's instance, which a competing member ignores. Its `pending` counts the entries delivered and not yet acknowledged, and its `lag`, when Redis reports one, counts the entries not yet delivered. The live frame limit is 64 KiB and the parking limit is 80 KiB.

Provision the worker with generation-scoped access to registration keys (`GET`), route type (`TYPE`) and stream metadata (`XINFO GROUPS`, `XINFO STREAM`). Delivery uses `XREADGROUP`, `XAUTOCLAIM`, `XCLAIM`, `XPENDING` and `XACK`. Parking requires both `XADD` and `XRANGE` on the member's parking stream. The worker uses `XRANGE` to check its reserved stream ID against the exact parked bytes, including after a lost write reply. Grant publishers `XADD` on their declared destinations, plus the connection grants under [A publish-only credential](#a-publish-only-credential). Saturation sampling uses `XLEN`. A replay operator reads the parking stream with `XRANGE` and appends to the target member's registered replay stream.

The worker uses `WATCH`, `UNWATCH`, `MULTI`, `EXEC`, `TIME` and `ACL WHOAMI`. Its grant also allows the connection commands a `redis` client can send: `CLIENT SETINFO` on every connection, whose refusal the client ignores, and `HELLO`, `CLIENT SETNAME` and `PING` when its options select RESP 3, a client name or a ping interval. Create its user with these commands, the generation's key pattern, the parking selectors for the members it serves and its `XADD` destinations, as below, and add `+xlen` for a process that samples saturation. The Redis qualification suites create their worker this way. For a broadcast grant, pass the single registered member named by the grant. Create each user on the primary and on every replica, because Redis does not replicate ACL users. Create them again on any node that restarts, because the qualified profile has no `aclfile` and a restarted node keeps only the `default` user.

<!-- snippet
import { TopologyManifest } from "@joaofnds/flume";
import { createClient } from "redis";

declare const manifest: TopologyManifest;
declare const admin: ReturnType<typeof createClient>;
declare const workerUsername: string;
declare const workerPassword: string;
-->
```ts
import { Topic } from "@joaofnds/flume";
import { RedisAddresses } from "@joaofnds/flume-redis";

const addresses = new RedisAddresses(manifest.generation);
const member = manifest.member(new Topic("orders"), { name: "billing" });
const destinations = [member.parking, new Topic("shipments")];
await admin.sendCommand([
	"ACL",
	"SETUSER",
	workerUsername,
	"reset",
	"on",
	`>${workerPassword}`,
	addresses.aclPattern,
	"+ping",
	"+hello",
	"+client|setname",
	"+client|setinfo",
	"+acl|whoami",
	"+time",
	"+get",
	"+type",
	"+xinfo|groups",
	"+xinfo|stream",
	"+xreadgroup",
	"+xclaim",
	"+xautoclaim",
	"+xpending",
	"+xack",
	"+xrange",
	"+watch",
	"+unwatch",
	"+multi",
	"+exec",
	...addresses.parkingSelectors([member]),
	`(+xadd ${destinations.map((topic) => `~${addresses.stream(topic)}`).join(" ")})`,
]);
```

Each selector is one argument to `ACL SETUSER`. To change a user's selectors later, pass `clearselectors` followed by every selector the user keeps, such as its publishing grants, in one command, because `clearselectors` removes them all. The hash selector grants `HGET HMGET HSET HDEL` on the member's root state and its `:record:<slot>` hashes. The string selector grants `GET SET SETRANGE DEL` on the `:attempt`, `:slot:recovery`, `:slot:<slot>` and `:stripe:<index>` keys. Slots and stripe indices range from zero through `member.parkingRetry.maxPending - 1`. The worker also needs `XRANGE` on the registered live and member replay streams to recover the original frame.

Code holding that credential directly can issue the underlying commands. Keep it within the worker's trust boundary, and give publishers and replay operators outside that boundary credentials of their own. Reserve `XGROUP`, `XTRIM`, topology key deletion, policy changes and ACL administration for the operator. Reserving `XTRIM` does not reserve trimming, because Redis applies the `MAXLEN` and `MINID` options of `XADD` under the `XADD` grant. A principal allowed to append can therefore delete entries no group has read and the bytes of entries still pending, whose pending references remain. Grant `XADD` on a live or parking stream only to principals inside that stream's trust boundary. Redis authorizes stream keys across groups, so workers sharing a key must belong to one trust domain. The worker grant's commands apply to every key under the generation's key pattern, so any worker credential of a generation can read, claim and acknowledge every member's entries and read every member's parking state strings. Treat each generation as one trust domain, and give workloads that must be isolated from each other separate generations or Redis instances.

The operator trims a live stream with `trim(topic, revision)` and a member replay stream with `trimReplay(member.parking, revision)`. Replay requires a `beforeReplay` evidence callback that covers the physical replay stream. Without it the replay frontier stays pinned. On Redis 8.2 or later it checks every declared group's original enrollment, last-delivered ID and oldest pending entry, then intersects the settled prefix with independent handling or parking evidence. An absent group, uncertain evidence or a pending gap pins the affected range. Each call selects up to 64 entries and observes at most 65 live frames. A changed membership revision invalidates the native transaction. The final command uses an explicit exclusive ID and Redis's `ACKED` guard. A retry keeps that same cutoff. Parking records stay available for redrive.

Parked records stay in their member's parking stream until the owner removes them. The operator removes old ones with `expireParked(member.parking, { retentionMs, expectedRevision })`, which deletes the records whose IDs are more than `retentionMs` older than Redis `TIME`, using `XTRIM MINID` under the deployment journal. Each call removes at most `maxEntries` records, 16 by default and at most 64, and returns `{ cutoff, removed }`. Call it again until `cutoff` is `null`, passing the journal's current revision each time, because a call that repeats the previous call's `expectedRevision` returns that call's result again and removes nothing. A retry of a failed call keeps the cutoff its first attempt recorded. `retentionMs` is at most 365 days and must exceed every member's `parkingRetry.episodeTimeoutMs` plus the registered `reclaim.minIdleTime`, because a record's ID is taken when its parking episode first reserves it, which can be that long before the append. Redis streams have no native age, so nothing removes a record between calls. A parked record therefore lives at least `retentionMs` minus the parking episode and the lease, and at most `retentionMs` plus the time until the next call that reaches it. Both bounds assume Flume assigns every parking ID and the Redis clock does not jump. A record appended with a future ID keeps itself and every record parked after it from expiring, because each later record takes an ID past it. A clock that jumps ahead, for example after a failover to a replica whose clock runs fast, removes records younger than `retentionMs`. A removed record can no longer be accepted for redrive. A record accepted before its removal stays in the `ReplayIntentStore` until a terminal relay receipt releases its payload, and the relayed copy stays in the member's replay stream until `trimReplay` removes it.

### A publish-only credential

Grant a process that only publishes `HELLO`, `CLIENT SETNAME` and `PING` for
the client options named above. Its `broker.connect()` reads the registration and route types with `GET`
and `TYPE` under the generation's key pattern and fails with `NOPERM` without
either. Grant it those and an `XADD` selector on the live streams it emits to.
`GET` under that pattern also lets the publisher read each member's parking
state strings.

<!-- snippet
import { RedisAddresses } from "@joaofnds/flume-redis";
import { createClient } from "redis";

declare const addresses: RedisAddresses;
declare const admin: ReturnType<typeof createClient>;
declare const publisherUsername: string;
declare const publisherPassword: string;
-->
```ts
import { Topic } from "@joaofnds/flume";

await admin.sendCommand([
	"ACL",
	"SETUSER",
	publisherUsername,
	"reset",
	"on",
	`>${publisherPassword}`,
	addresses.aclPattern,
	"+ping",
	"+hello",
	"+client|setname",
	"+get",
	"+type",
	`(+xadd ~${addresses.stream(new Topic("orders"))})`,
]);
```

Listing parked records with `ParkingOperator.list` over
`broker.parkingTransport()` needs the same connection and key-pattern grants
and an `XRANGE` selector on the members' parking streams.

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

Use a dedicated capacity domain with finite `maxmemory`, `noeviction`, a persistent ACL file, and an inventory of every administrator and runtime principal. The operator samples `INFO memory` and pauses live and replay `XADD` at 75% of configured memory by updating and saving the declared role selectors. Existing writers see the same server-side refusal as newly connected writers. Settlement, reclaim, parking, parking decisions and grant claims retain their permissions. Resume after authorized trimming has restored headroom and the operator has verified the roles.

Sampling leaves an interval in which additional pushes can reach the hard Redis limit. At that limit a parking write can also receive `OOM`. A failed parking attempt leaves the original pending for retry. Redis memory used for eviction accounting, RSS, persistence files and replication buffers are separate capacity measurements. A replica can continue applying the primary’s replication stream while its local live-write permissions are closed.

Run `RedisPressureOperator` from an administrative process independent of the workers. Give it the registered journal and receipt and the full inventory of the primary and its promotable replicas. Each inventory entry pins the expected Redis run ID, role, memory ceiling, administrators, and each runtime principal's allowed live and parking topics. A string in `runtimeUsers` grants all declared live and parking streams. Declare each replay entitlement explicitly in `{ principal, live, parking, replay }`. Each item in `replay` is the target member’s parking address. An empty `live` list supports a parking-only or replay-only principal.

Call `sample(journal.status().revision)` on the deployment's polling interval. It verifies peer addresses, replication lineage and native roles. A crossing on any node pauses live writes across the inventory and persists the ACL file on each node. After an operator process restart, reopen the journal with the same verified inventory. `resume(journal.status().revision)` checks every node's headroom and requires a positive trim receipt for this generation newer than the pause. If a resume fails to persist the ACL on any node, the operator restores the fleet pause and reports the error. A rollback that still needs work remains pending in the journal.

For each inventory entry, use a dedicated `new RedisPressureConnection(runId, { url, username, password })` from `@joaofnds/flume-redis/operator`. Supply one direct endpoint per Redis process. A gateway that can change backends on the same open socket cannot satisfy the identity check. First use checks the native run ID on the command socket. The connection admits 16 requests and bounds each call, including the first handshake, by `timeoutMs` (5000 ms by default, configurable from 100 to 10000 ms). Dispose of a failed connection. A new connection to the enrolled run ID can reconcile a pending action. A replacement process needs a new generation.

The first pressure action binds the generation to its run IDs and roles. The inventory accepts one primary and up to 63 promotable replicas. The local failover qualification uses one primary and one replica with separate AOF volumes on the same host. Following a restart or role change, keep application ingress under the deployment fence. Provision and enroll a fresh generation with its actual inventory and run its first pressure sample under that fence.

### Retire an interrupted pressure action

A journal with a pending pressure action blocks generation cutover. If its original process has disappeared, reopen the original journal and read `journal.status().pending`. Pass that operation’s exact ID, manifest, registered receipt and original reclaim settings to the recovery function.

<!-- snippet
import { TopologyManifest } from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { ReclaimOptions, RedisTopologyReceipt } from "@joaofnds/flume-redis";
import { PendingRedisPressure, RedisPressureRetirementFence } from "@joaofnds/flume-redis/operator";

declare const journal: DeploymentJournal;
declare const manifest: TopologyManifest;
declare const registration: RedisTopologyReceipt;
declare const pending: PendingRedisPressure;
declare const retirementFence: RedisPressureRetirementFence;
declare const reclaim: ReclaimOptions;
-->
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

<!-- snippet
import { TopologyManifest } from "@joaofnds/flume";
import { RedisStreamsBroker, RedisTopologyReceipt } from "@joaofnds/flume-redis";

declare const manifest: TopologyManifest;
declare const registration: RedisTopologyReceipt;
-->
```ts
const broker = new RedisStreamsBroker({
  manifest, registration,
  redis: { url: "redis://localhost:6379" },
  transport: { publish: { maxCount: 32 } },
});
broker.transportSettings.publish.maxCount; // { value: 32, unit: "operations", source: "override" }
broker.transportSettings.settlement.timeoutMs; // { value: 5000, unit: "ms", source: "default" }
```

Repeated `ack()` calls on one delivery share a result. For deliveries passed directly to the raw adapter callback, acknowledgements may be batched. The reader rechecks each entry's lease and connections before submission. Expired entries receive `SettlementUnconfirmedError` and healthy siblings proceed. A full Redis count confirms every submitted group entry. A zero or partial count, or a lost reply, leaves every submitted entry unconfirmed.

An attempt pins its reader, publisher and control sockets. Flume-managed handler settlement also checks the pending owner and delivery count, then watches an expiring Redis delivery token when submitting the original's individual `XACK`. Lease expiry aborts the watched transaction. All participants must respect the registered lease. Raw `XACK` addresses only stream, group and ID, and Redis permits an external consumer to force an early `XCLAIM`. A raw acknowledgement received after such a transfer can remove the new owner's pending entry. Handlers should make observable effects idempotent under duplicate deliveries.

On reclaim, an absent pending row, a different owner or an invalid delivery count suppresses that entry. The adapter reports its stream, group and ID through `BrokerProbe.deliveryIssue`. A late record reports `admission-refused` before dispatch. A rejecting delivery callback reports `dispatch-failed`. Neither is reported once the consumer begins to stop, whether through `broker.close()`, `stop()` on the handle `broker.consume()` returns, or an end that `consumerStopped` reports. A stopping consumer refuses new admissions and unsubmitted settlements, and the entries left pending return to a reader after the lease. A Flume host still logs each refused or failed acknowledgement as `flume.ack_failed` at `warn`. The same observation identifies pending entries removed by external trimming and oversized foreign entries retained in the stream. Bounded native records with one `payload` may carry ancillary fields. When the payload field is missing or duplicated, quarantine preserves the original binary field names, values, order and duplicates. Each field name and value starts with a four-byte unsigned big-endian byte length. Normal redrive skips quarantined records.

## Member-targeted replay

Open the relay journal on storage owned by the operator. Give its Redis connection permission to read the member's parking stream and append to its replay stream. Persist the selected event and the request ID issued by `newRequestId()` in the caller's authorization record before calling `accept`. Reopening that same record lets a caller retry a lost acceptance reply even after the parking source expires.

<!-- snippet
import { ManifestSubscription } from "@joaofnds/flume";
import { ParkedEvent } from "@joaofnds/flume/operator";
import { RedisStreamsBroker } from "@joaofnds/flume-redis";

interface Approval {
  readonly event: ParkedEvent;
  readonly requestId: string;
}

declare const operatorBroker: RedisStreamsBroker;
declare const member: ManifestSubscription;
declare const approvals: {
  insertIfAbsent(approvalId: string, approval: Approval): Promise<Approval>;
  load(approvalId: string): Promise<Approval>;
};
-->
```ts
import { ParkingOperator, ReplayIntentStore } from "@joaofnds/flume/operator";

const relay = new ParkingOperator(
  operatorBroker.parkingTransport(),
  ReplayIntentStore.open("/var/lib/orders/parking-relay"),
);
// approvals is the caller's durable store, keyed by its unique approval ID.
async function authorizeReplay(approvalId: string) {
  const page = await relay.list(member.parking, undefined, 32);
  const row = page.entries.find((entry) => entry.status === "ready");
  if (row?.status !== "ready") return;
  await approvals.insertIfAbsent(approvalId, {
    event: row.event,
    requestId: relay.newRequestId(),
  });
  return sendSavedApproval(approvalId);
}

async function sendSavedApproval(approvalId: string) {
  // Also use this entry point after a restart or a lost reply.
  const approval = await approvals.load(approvalId);
  const intent = await relay.accept(member.parking, approval.event, approval.requestId);
  return relay.relay(member.parking, intent.id);
}
```

Each member has an exclusive physical replay stream and group, including each registered broadcast instance. The member's single reader shares its existing execution slots across live and replay. While both have backlog it alternates fresh reads. It samples replay backlog and pending work at most once every 250 ms and caps an idle live read at the next inspection. Each route keeps its own reclaim cursor, acknowledgement batch and retention frontier. `broker.parkingTransport().sendLive(topic, attempt)` publishes a host outbox reservation through the ordinary live route.

## Parking decisions and recovery

Before invoking the handler, the worker reserves one durable member slot and records the original's delivery count and a fingerprint of its bytes. The bytes stay in the pending stream entry. If Redis refuses that reservation, the handler stays idle. A permanent decision takes effect when the worker deletes the reservation's permission to invoke. A process crash before that point permits ordinary at-least-once delivery within the handler budget. After that point, another worker can finish parking with the original count and bytes. It reads the bytes back from the stream entry and checks them against the fingerprint. The parking frame is saved in the slot when the first parking attempt is reserved. The default allows eight parking attempts over four minutes from the first reservation, one active append per sink, and 64 occupied slots per member. At 80 KiB per parking frame the slots can hold up to 5 MiB of frame bodies plus Redis metadata.

Each attempt charges the original's budget and reserves a candidate stream ID and expiring token using Redis server time before inspecting the sink. A missing or mistyped stream or a lost inspection permission can therefore exhaust the registered budget and open a repairable incident. Before `XADD NOMKSTREAM` the worker checks source ownership, the registered sink and both delivery and attempt tokens. Redis aborts the watched append if a token expires or changes. If a write reply is lost, the worker reads that exact stream ID and verifies the original route, source position and full bytes before recording confirmation. If the position belongs to another original, or is absent behind the stream's last generated ID, the worker watches the stream while recording a new target. A full member holds fresh reads while giving eligible recorded originals turns. Other members can continue.

Use `RedisParkingOperator` from `@joaofnds/flume-redis/operator` on a dedicated administrative RESP2 connection. Each native command has a ten-second deadline. A command timeout or lost connection retires that client. Open a new connection and inspect the recorded result before retrying a mutation. The operator's methods that write do so in one watched transaction. When a worker changes the parking state during the call, the call rejects with the `redis` package's `WatchError` and has written nothing, so call it again. Read `incident(member)` for the sink's durable error-level incident and `inspect(member, route, nativePosition)` for the original's issue, attempt count and token. After repairing a denied permission, missing sink or memory shortage, pass that token to `retryAfterRecovery(member, route, nativePosition, token)`. The operator verifies the registered sink, the recorded principal's permissions for `XRANGE`, `XINFO STREAM` and `XADD` and memory headroom, then conditionally permits one trial.

For an exhausted unknown outcome without a matching sink receipt, call `issueChallenge(member, route, nativePosition, token)`. Have the affected worker call `workerBroker.proveParkingRecovery(member, route, nativePosition, nonce)` through its actual publisher within five seconds. It sends the held frame using the impossible stream ID `0-0` and checks the specific Redis rejection. A lost reply, expired nonce, denied append or missing sink leaves the original held. A successful challenge lets the operator authorize one trial. Only administrators require `GET SET DEL WATCH` for the expiring proof string `<parkingState>:proof:<slot>`. Redis watches this string through trial authorization, so a slow management command cannot extend the five-second proof. After Redis confirms the original's `XACK`, the worker releases the saved frame and slot. A replacement also reconciles these automatically by checking the physical source's pending list. Losing the `XACK` reply leaves that acknowledgement unconfirmed to the caller.

## License

Apache-2.0. See [LICENSE](LICENSE).
