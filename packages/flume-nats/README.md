# @joaofnds/flume-nats

NATS [JetStream](https://docs.nats.io/nats-concepts/jetstream) broker adapter for
[`@joaofnds/flume`](../flume) provides durable, at-least-once event processing
through JetStream streams and per-handler durable consumers.

## Run the local quickstart

From a clean checkout on a machine with the repository's Bun version, Node and a local Docker daemon with Compose, run:

```sh
bun install --frozen-lockfile
FLUME_WORKLOAD_PROFILE=replicated bun run nx run @joaofnds/flume-bench:qualify:packed-quickstart --skip-nx-cache
```

The fixture starts three authenticated JetStream servers with separate stores, supplies the credentials and installs the packed libraries into an empty consumer project. The NATS job example reports one effect and one parked delivery. The service-event example reports two of each. The fixture removes its resources on exit. [Runnable worker](../flume-bench/examples/packed-quickstart.cjs) · [Custom backoff](../flume-bench/examples/packed-tuning.cjs)

## Run a worker

Provision the generation as described below. Mount its `billing-registration.json` read-only and give the worker its restricted NATS username, password and private inbox prefix.

<!-- snippet
declare function chargeCardOnce(producer: string, eventId: string, payload: unknown): Promise<void>;
-->
```ts
import { readFile } from "node:fs/promises";
import { Flume, JsonCodec, SystemClock, LoggingProbe, Topic, TopologyManifest } from "@joaofnds/flume";
import { LoggingBrokerProbe, NatsStreamsBroker, NatsTopology } from "@joaofnds/flume-nats";

const { declaration, registration, profile } = JSON.parse(await readFile("billing-registration.json", "utf8"));
const manifest = new TopologyManifest(declaration);
const topology = new NatsTopology(manifest, registration, profile);
const runtimeConnection = {
  servers: process.env.NATS_SERVERS?.split(","),
  user: process.env.NATS_RUNTIME_USER,
  pass: process.env.NATS_RUNTIME_PASSWORD,
  inboxPrefix: process.env.NATS_INBOX_PREFIX,
};
const broker = new NatsStreamsBroker({ topology, nats: runtimeConnection }, new LoggingBrokerProbe());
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

`NATS_SERVERS` lists the servers separated by commas, such as `nats-a:4222,nats-b:4222,nats-c:4222`. The client takes several servers only as an array and refuses a comma-separated string as an invalid address. Register each handler on its declared member from `manifest.member`. The form `flume.on(topic, name, handler)` registers the member with default settings, so `flume.start()` rejects it with `TopologyMismatchError` when the declaration overrides them, as a service-event member does. `LoggingBrokerProbe` logs the adapter's connection and delivery diagnostics.

`chargeCardOnce` is the application handler. Use the producer and the event ID together as the idempotency key at the payment provider, since two producers can assign the same ID. For effects in a local database, commit the effect and its receipt in one transaction.

## Install

```
bun add @joaofnds/flume @joaofnds/flume-nats @nats-io/transport-node@3.4.0 @nats-io/jetstream@3.4.0
```

`@nats-io/transport-node` and `@nats-io/jetstream` are peer dependencies.
[Qualified deployment profile](#qualified-deployment-profile) names the one
NATS Server release that is qualified.
The package bundles a private copy of the 3.4.0 TCP protocol and driver. This
release of the SDK selects transport through a module-wide factory. The private
copy makes an interrupted CONNECT handshake finish on socket closure. It
lets a Flume connection own its sockets and DNS requests while applications
continue using their own TCP and WebSocket clients. SDK errors keep their
public constructors. Native wire debugging exposes authenticated protocol frames and
is refused. Supply a broker probe for connection and delivery diagnostics. Bundled license texts ship under `dist/licenses`.

## Qualified deployment profile

The workload and failover cells run three NATS Server 2.15.3 servers in one
cluster. Each server has its own file store and this JetStream configuration.
Other server versions and other JetStream storage settings are not qualified.
Several other fault suites use a single server or a smaller store.

```
jetstream {
  store_dir: "/data/jetstream"
  max_file_store: 1GB
  sync_interval: always
}
```

Every stream uses the replicated profile described under
[Register a generation](#register-a-generation), and every client
authenticates as a user of one account whose JetStream `max_file` is `3GB`,
three times `max_file_store`, as shown under [Size the store](#size-the-store).
In the
[reference workloads](../flume/README.md#release-qualification) each server
keeps its file store on tmpfs, so every sync returns without reaching a disk
and no storage speed is qualified for JetStream. The failover cells keep each
store on a Docker volume on the host's disk. With each store on such a volume,
the reference workloads fell short of the steady-delivery gate on the
qualification host: emits were refused, and fewer deliveries settled than were
offered. Slow storage delays each publish's confirmation, and the default
publish window holds 64 unconfirmed operations. At the reference rate of 200
events per second, a stream that takes longer than about 320 ms to confirm
fills that window, and `emit` then fails as `refused` until confirmations
return. Before you rely on the reference rate, measure publish confirmation
time and how fast each durable's acknowledgement floor advances on your own
storage at your own rate.

At the default budgets each live topic reserves 1 GiB on every server, so this
store holds one topic of one generation, which is the shape the workload cells
run. Read [Size the store](#size-the-store) before adding a topic or running a
generation cutover.

In the workload and failover cells, workers connect as a runtime user whose
grants use wildcards over Flume's live, parking and control subjects and the
JetStream requests a worker makes. The exact per-stream worker grants described
under Register a generation run only in the generation cutover suite, and the
parking replay suite gives exact grants to its replay operator alone. Neither
runs under the reference load.

To see whether a subscription keeps up, call
`topology.inspectConsumer(manager, member)` with a JetStream manager on a
connection whose credential can read stream and consumer info. Pass `"replay"`
as a third argument for the member's replay durable. The call checks the
registered stream and durable, then returns JetStream's consumer info.
`num_pending` counts records not yet delivered to the durable and
`num_ack_pending` counts delivered records awaiting settlement. A `num_pending`
that keeps growing means the subscription is falling behind its publishers.
Each call makes two JetStream API requests, so sample it on your metrics
interval.

## Register a generation

The deployment owner declares each live topic and its entitled subscriptions in a
handler-free `TopologyManifest`. Each live topic has one file-backed stream
with one exact subject. Each subscription and broadcast instance has its own
parking stream. The replicated profile uses three replicas, Limits retention,
DiscardNew, a 30 s acknowledgement lease, and byte limits of 768 MiB live and
256 MiB parking per declared live topic. The owner divides the parking quota
equally across the topic's declared members. Each member pays for its parking
stream and a separate file-backed stream containing its latest parking decisions.
The control stream retains one compare-and-set snapshot. Its capacity is the
smaller of one quarter of the member's parking budget and 8 KiB per allowed
pending decision plus 2 KiB. A full partition refuses writes
until the owner verifies and removes a settled prefix.

Pass `NatsTopologyOptions` as the operator's fourth argument to change these
settings. `liveBytes` and `parkingBytes` are the per-topic budgets in bytes.
Each is a safe integer no larger than its default. The replicated profile also
needs room for one frame plus 1 KiB, so `liveBytes` is at least
`MAX_LIVE_FRAME_BYTES + 1024` and `parkingBytes` at least
`MAX_PARKING_FRAME_BYTES + 1024`. `ackWaitMs` sets the acknowledgement lease
from 15000 to 120000 ms. `profile` selects `"replicated"` or
`"single-node-test"`. The journal records these settings in the generation's
contract. Give the runtime's `NatsTopology` the same settings as its third
argument, because a runtime with other settings fails its stream checks with
`TopologyMismatchError`.

`parkingRetentionMs` sets how long a parked record stays in its member's parking
stream. JetStream removes each record that long after its append, because the
setting becomes the parking stream's `max_age`. Live, replay and control streams
keep no age. Unset, the default, keeps parked records until the owner removes
them. The value is at most 365 days and must exceed every member's
`parkingRetry.episodeTimeoutMs` plus `ackWaitMs`, so no record expires while the
parking episode that wrote it or its original's lease is still running. A
removed record can no longer be accepted for redrive. A record accepted before
its removal stays in the `ReplayIntentStore` until a terminal relay receipt
releases its payload, and the relayed copy stays in the member's replay stream
until `purgeReplay` removes it.

Flume accepts live frames up to 64 KiB and parking frames up to 80 KiB.
JetStream counts both headers and body toward the stream's `max_msg_size`.
The operator adds exactly 36 bytes plus the physical stream name's byte length
for the pinned client's `Nats-Expected-Stream` header block. The parking stream
also reserves the largest `Flume-Park-Id` and `Nats-Expected-Last-Sequence`
headers. A raw native
publisher that omits that header can send a larger body up to the same combined
ceiling. Managed consumers still enforce the Flume frame limit on delivery.

The following declaration matches the billing worker above.

```ts
import { TopologyManifest } from "@joaofnds/flume";

const declaration = {
  generation: "billing-2026",
  topics: [{
    name: "order.placed",
    subscriptions: [{ namespace: "billing", name: "charge-card", startFrom: "new" }],
  }],
} as const;
const manifest = new TopologyManifest(declaration);
```

On the administrative host, open the deployment's journal and provision the
manifest with an admin JetStream manager. The operator subpaths load the
local SQLite journal. Application workers only need the runtime package.

<!-- snippet
import { TopologyManifest } from "@joaofnds/flume";

declare const declaration: unknown;
declare const manifest: TopologyManifest;
-->
```ts
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { NatsTopologyOperator } from "@joaofnds/flume-nats/operator";
import { writeFile } from "node:fs/promises";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";

const journal = DeploymentJournal.create("./billing-journal", "billing");
const profile = { liveBytes: 768 * 1024 ** 2, parkingBytes: 256 * 1024 ** 2 };
const admin = await connect({
  servers: process.env.NATS_SERVERS?.split(","),
  user: process.env.NATS_ADMIN_USER,
  pass: process.env.NATS_ADMIN_PASSWORD,
});
try {
  const manager = await jetstreamManager(admin);
  const registration = await new NatsTopologyOperator(journal, manager, manifest, profile).provision();
  await writeFile("billing-registration.json", JSON.stringify({ declaration, registration, profile }), { mode: 0o600 });
} finally {
  await admin.close();
}
```

Create the journal once with `DeploymentJournal.create(directory, deployment)`
in a new directory on durable local storage. On later starts, reopen that directory with `DeploymentJournal.open("./billing-journal", "billing")`. Every administrative process for
this deployment must use the same directory. Pass the serialized registration,
manifest and profile settings to the runtime. The owner records a separate
operation ID and receipt for each stream and durable. For staged enrollment,
register the live and parking streams with `registerStream(topic)` and
`registerStream(member.parking)`. Register the parking decision stream with
`registerStream(member.parking, "control")`. Register the member's replay stream with
`registerStream(member.parking, "replay")`. Call `enroll(member)` at the
intended live start and `enroll(member, "replay")` for its replay durable. A new member starts at the captured tail
plus one. A beginning member starts at the first retained record. Retrying
enrollment through the journal preserves that frontier across intervening writes.

A provision that fails part way, for example when JetStream refuses a stream for
lack of storage, keeps the streams it created and leaves the failed operation
pending in the journal. Fix the cause in the servers or their stores, then run
the same `provision()` with the same manifest and settings through the same
journal. It resumes from the pending operation and completes. While the
operation is pending, a provision with other settings fails with
`registered topology contract differs` at a resource the journal already
recorded, or with `another topology operation is pending`. The journal has no
way to abandon a pending provision, so settings the store cannot hold need a
new generation provisioned through a new journal.

Before use, the runtime compares the stream and durable creation timestamps,
exact subject, storage, retention, durable policy and manifest revision. A
replacement socket must pass the same checks. Missing or incompatible resources
prevent delivery. The stream comparison also covers its limits, maximum age
and discard policy. A broker started against a live stream edited to add a
maximum age refuses to consume and refuses publishes. Expiring live records by
age and discarding old records when a stream is full are therefore not
supported. The same checks bind the replay stream and durable to the registered
member. Include both pairs of receipts when moving an installation to this
profile.

The `single-node-test` profile provisions one replica for disposable tests.
Both profiles store one copy of a record per successful publish per replica.
Stream and durable names and subjects are bounded to 255 bytes. The v3 physical
namespace uses base64url-encoded components. The manifest and facade reserve routing
wildcard syntax in live topic names.
Broadcast enrollment requires a declared, stable instance identity. Calling
`flume.on(member, handler)` uses the identity on that member. An explicit
`NatsStreamsBroker` instance ID must agree with the declaration.

Authorize the runtime to write its exact parking control subject and request
`$JS.API.STREAM.INFO.<control-stream>`, `$JS.API.STREAM.MSG.GET.<control-stream>`
and `$JS.API.STREAM.MSG.GET.<parking-stream>`. These requests read the registered
decision snapshot and reconcile the result of an ambiguous parking write.
Authorize the runtime to publish to its exact entitled live and parking subjects,
`$JS.API.INFO`, `$JS.API.STREAM.INFO.<stream>` for its live, parking, control
and replay streams, `$JS.API.CONSUMER.INFO.<stream>.<durable>`,
`$JS.API.CONSUMER.MSG.NEXT.<stream>.<durable>`, and
`$JS.ACK.<stream>.<durable>.>`. Assign a private `inboxPrefix` and allow
subscriptions only beneath that prefix. The owner holds the credentials for
create, update, delete and purge. Keep administrative changes fenced while
writers or consumers can use a validated resource. An administrative bypass
requires stopping ingress and reconciling the manifest against retained data.
ACK and TERM share a native reply subject. Give settlement credentials only to
the managed worker whose handling and parking outcomes the operator trusts.

Grant the worker INFO, NEXT and ACK permissions on both its live and replay
stream/durable pairs. `natsReplayAddress(member, generation)` returns the exact
replay subject and stream name for the selected member, including its broadcast
instance. Give publish permission on that subject to the replay operator.
A replay operator reads the registered parking stream via
`$JS.API.STREAM.MSG.GET.<parking-stream>` and checks parking and replay
stream INFO plus replay consumer INFO before publishing. Each replay stream allows exactly one durable. Send and bind verify its registered identity and the native consumer count.

`addressFor(topic, generation)` returns a live stream name and subject, and
`subjectFor(topic, generation)` the subject alone. `addressFor(member.parking,
generation)` returns the parking pair, and `"control"` as a third argument
returns the control pair. `topology.consumerReceipt(member)` and
`topology.consumerReceipt(member, "replay")` return each durable with its
stream. This function builds a competing member's worker grants from them.
A broadcast member's credentials come from the grant issuance under
[Attach a broadcast member](#attach-a-broadcast-member).

<!-- snippet
import { ManifestSubscription } from "@joaofnds/flume";
-->
```ts
import { addressFor, NatsTopology } from "@joaofnds/flume-nats";

function workerGrants(topology: NatsTopology, member: ManifestSubscription, inboxPrefix: string) {
  const generation = topology.manifest.generation;
  const live = addressFor(member.topic, generation);
  const parking = addressFor(member.parking, generation);
  const control = addressFor(member.parking, generation, "control");
  const durables = [topology.consumerReceipt(member), topology.consumerReceipt(member, "replay")];
  return {
    publish: [
      live.subject, parking.subject, control.subject, "$JS.API.INFO", "$SYS.REQ.USER.INFO",
      ...[live, parking, control].map(({ stream }) => `$JS.API.STREAM.INFO.${stream.name}`),
      ...[control, parking].map(({ stream }) => `$JS.API.STREAM.MSG.GET.${stream.name}`),
      ...durables.flatMap(({ stream: { stream }, durable }) => [
        ...(stream === live.stream.name ? [] : [`$JS.API.STREAM.INFO.${stream}`]),
        `$JS.API.CONSUMER.INFO.${stream}.${durable}`,
        `$JS.API.CONSUMER.MSG.NEXT.${stream}.${durable}`,
        `$JS.ACK.${stream}.${durable}.>`,
      ]),
    ],
    subscribe: [`${inboxPrefix}.>`],
  };
}
```

A process that only publishes needs publish permission on each live subject it
emits to, `$JS.API.INFO` and `$JS.API.STREAM.INFO.<live-stream>`, and
subscriptions beneath its private inbox prefix. Missing either INFO grant
refuses publication with a permissions violation.

Open `NatsParkingTransport.connect(topology, connectionOptions)` from
`@joaofnds/flume-nats/operator` with an operator credential. Its
`page(parking, after?, limit?)` scans up to 32 native positions by default,
with a maximum of 64. `read(parking, position)` reads one record.
The durable relay supplies each attempt to `send(parking, attempt)`.
The selected member receives the original bytes and the validated replay ID.
A separately credentialed host outbox uses `sendLive(topic, attempt)` for
initial publication. Closing the transport retires its dedicated socket.
Listing parked records with `ParkingOperator.list` needs only publish
permission on `$JS.API.INFO`, `$JS.API.STREAM.INFO.<parking-stream>` and
`$JS.API.STREAM.MSG.GET.<parking-stream>`, and subscriptions beneath the
credential's inbox prefix.

After `ParkingOperator.accept` confirms, the intent store owns a copy of the
original envelope. Retrying the accepted request can resume it after its parking
position expires. A new request still needs a readable original. Each physical
retry carries the same `Flume-Replay-Id`. JetStream can retain multiple native
positions for it, both within and beyond the stream's duplicate window, because
the relay uses no `Nats-Msg-Id`. The receipt confirms publication. The selected
member acknowledges each native position and can use the replay ID to identify
a repeated effect.

An unresolved permanent failure keeps its original on the live or replay durable.
The adapter first records the parking decision, original position and retry budget
under the member's control stream. Delivery after a process restart resumes that
decision. One active parking write per member carries the expected previous
parking sequence, so a delayed request loses authority once a later write wins.
A confirmed park followed by a lost original acknowledgement only needs another
acknowledgement. A handler outcome lost before the decision reaches JetStream
retains ordinary at-least-once execution semantics.

The member's `parkingRetry` controls the stored attempt count, server-clock
deadline, retry spacing, command timeout and unresolved decision limit. The
worker reserves capacity for a new parking decision before invoking its handler.
Replicas retry competing grant writes within the handler and settlement budgets.
An active replica can reuse its capacity between deliveries. It returns slots
left idle for 100 ms, while abandoned reservations expire on the broker clock.
The defaults allow eight attempts within four minutes, with a five-second first
interval, a 30-second cap and equal jitter. After the bound, the original stays
pending. The broker records a stable sink incident under the control-stream CAS.
`transport.parkingIncident(member.parking)` reads its ID and recovery time even
after a process crash. The live observer logs `flume.broker.parking_stalled`
on a best-effort basis after the incident is saved. Inspect the retained decision's attempts, deadline and active send
with `transport.parkingDecision(member.parking, { route, position })`. After repairing the sink, use
`transport.authorizeParkingTrial(member.parking, { route: "live", position })`.
Use `route: "replay"` for a replay source. The operator needs exact control-stream
write and read privileges and parking stream INFO. It verifies space before
issuing a challenge valid for one configured episode interval. On redelivery the
worker requests `$SYS.REQ.USER.INFO` on its own connection, verifies its current
permission to publish to the exact parking subject and rechecks capacity. Grant
the worker this self-inspection request for recovery. A successful observation
authorizes one trial on that connection before the challenge expires. It writes a zero-body fence to the registered parking subject, then sends
the frame with the fence's expected sequence. Operator pages skip these markers.
Failed trials retain the original and require fresh recovery authorization.

Live and replay share the partition's live-storage allowance. Each broadcast
member reserves 128 KiB for its witness and 1 KiB for each of its 128 possible
claims. Half the remaining space funds replay streams, divided equally among
members. The live stream receives the remainder. Parking keeps its separate
budget. `NatsRetentionOperator.purgeReplay(parking, revision)` reclaims the
confirmed replay prefix using its own registered stream and durable receipts.
Record the native route alongside the stream sequence in settlement evidence,
because the same sequence number can occur on both streams.

### Size the store

Each declared live topic reserves at most `liveBytes + parkingBytes` on every
server, however many members it declares. That is 1 GiB at the defaults, so the
qualified 1 GB store holds one topic of one generation. A generation cutover
provisions the replacement beside the old generation, so the store must hold
both while they coexist. Neither a larger store nor smaller budgets has run
under the reference load.

Size `max_file_store` for every topic of every generation that exists at once,
because placement does not enforce the sum. In one manual rehearsal outside
the qualification suites, on a three-server NATS 2.15.3 cluster with an 8 MB
store, placement refused one stream larger than the remaining store but
admitted several smaller streams that together exceeded the store when they
were created in quick succession, as the operator creates them. When that store
filled before its streams reached their own limits, publishes failed with
JetStream error 10023, `insufficient resources`, and every stream on that store
stopped serving reads and writes until one stream was deleted. Deleting a
stream destroys its records and its registered identity, so it is not a
recovery step for a deployment.

An account file limit makes JetStream refuse the excess stream at provisioning
with error 10047, `insufficient storage resources available`, which leaves the
provision pending as described above. The limit counts every replica, so in a
three-server cluster where every stream has three replicas, set the account's
`max_file` to three times `max_file_store`. The qualified profile carries that
limit, and the reference workloads run under it. The topology qualification
drives the limit on three 64 MB stores. The provision that crosses it is
refused and stays pending, the streams it already created keep their leader and
replicas, and once another stream in the account is removed to make room, the
same provision resumes and completes. For about 3 seconds after the space was
freed, placement still refused the stream with error 10005, `no suitable peers
for placement, insufficient storage`, so retry the provision until it
completes. Every Flume user, the
administrator, workers, publishers and replay operators, must be in the same
account as the streams, because an account sees only its own streams.

```
accounts {
  FLUME: {
    jetstream: { max_file: 3GB }
    users: [
      { user: flume-admin, password: $FLUME_ADMIN_PASSWORD }
      # every worker, publisher and replay operator user goes here as well
    ]
  }
}
```

## Attach a broadcast member

Provision the manifest with `NatsTopologyOperator.provision()` before issuing a
grant. The deployment owner supplies the credential fence for every eligible
endpoint. It inventories prior access, retires old connections and outstanding
requests, and verifies the fence before the store changes the stable member's
current issuance. Use a distinct NATS principal for each incarnation.

<!-- snippet
import { BroadcastCredentialFence, DeploymentJournal } from "@joaofnds/flume/operator";
import { ManifestSubscription } from "@joaofnds/flume";
import { NatsBroadcastGrant, NatsTopology } from "@joaofnds/flume-nats";
import { JetStreamManager } from "@nats-io/jetstream";

declare const journal: DeploymentJournal;
declare const adminManager: JetStreamManager;
declare const topology: NatsTopology;
declare const credentialFence: BroadcastCredentialFence<NatsBroadcastGrant>;
declare const member: ManifestSubscription;
declare const nextPrincipal: string;
-->
```ts
import { natsBroadcastGrantOperator } from "@joaofnds/flume-nats/operator";

const issuer = natsBroadcastGrantOperator(journal, adminManager, topology, credentialFence);
const grant = await issuer.issue(member, nextPrincipal, journal.status().revision);
```

The member's registered witness stream binds its durable, live stream and
deployment authority to one physical incarnation. Each issuance uses two native compare-and-set writes. The first reserves the
next grant and the second pins the creation timestamp of its one-use claim stream.
A replay of a committed issuance verifies that physical stream still exists. A
competing issuance based on the same predecessor must reconcile with the
winner. The witness reserves 128 KiB per replica for at most 128 issuances.
Its DiscardNew policy preserves every record. A member at its limit requires a
new topology generation. Include the witness reservation, the claim streams
and their JetStream metadata in the account's replicated storage budget.

Pass that grant to the runtime alongside its own credential.

<!-- snippet
import { NodeConnectionOptions } from "@nats-io/transport-node";
import { NatsBroadcastGrant, NatsStreamsBroker, NatsTopology } from "@joaofnds/flume-nats";

declare const topology: NatsTopology;
declare const runtimeConnection: NodeConnectionOptions;
declare const grant: NatsBroadcastGrant;
-->
```ts
const broker = new NatsStreamsBroker({
  topology, nats: runtimeConnection, broadcastGrants: [grant],
});
```

Give that principal permission to publish to `$SYS.REQ.USER.INFO`, its exact
`natsClaimAddress(grant).subject` and `$JS.API.STREAM.INFO.<claim-stream>`. For the registered member witness, allow
`$JS.API.STREAM.INFO.<witness-stream>`
in addition to the delivery permissions. Only the deployment authority can write the witness.
The adapter compares the authenticated user returned by the server and the
registered stream and durable identities. Before pulling, it publishes one
claim with expected last subject sequence zero. The dedicated exact-subject
stream holds at most one record, rejects further writes, denies record deletion
and purge, and has no expiry. Its file budget is 1 KiB per replica per retained
issuance, plus JetStream stream metadata and replication overhead.

Only a confirmed claimant can activate its handle. Its native reconnect or
managed connection replacement rechecks the original physical claim. A
second handle, a copied grant, or a new process after a crash cannot consume
under an already used grant. A lost claim reply can occupy the grant even
though its caller cannot start. Before replacing it, the deployment operator
must fence every previous credential and outstanding native request, then
issue a new grant. A raw NATS client with pull or ACK permission can use that
permission directly. Restrict credentials to the managed runtime and apply
the deployment's physical fence when transferring ownership.

## Reclaim a settled live prefix

Construct `NatsRetentionOperator(journal, adminManager, topology, evidence)`
from the operator subpath. Call `purge(liveTopic, journal.status().revision)`.
The owner records the exact stream incarnation, membership, acknowledgement
floors and exclusive cutoff before submitting a purge. Each call covers up to
1,024 sequence numbers. The result's `through` is the last removed sequence,
or the sequence immediately before the retained head when nothing is removable.

Supply a `NatsSettlementEvidence` reader for the trusted host's committed
effects and confirmed parking records. For each supplied stream incarnation,
durable incarnation and entitled range, return the last consecutive stream
sequence with verified evidence. Return `undefined` for an unverified first
position. A missing effect, failed parking write or outstanding delivery pins
that record and everything after it. Acknowledgements, TERM and finite-delivery
exhaustion can move the native floor without a handler effect. Probe
notifications carry no durable receipt for an application transaction.

Use an asynchronous evidence provider that leaves the event loop responsive. It receives an `AbortSignal` as its second argument. Set `evidence.timeoutMs` to override the 5000 ms budget shared by all host lookups in a single operation, including revalidation. A deadline aborts the signal and releases the journal writer. A still-pending host promise retains a separate deployment-wide read permit. An overlapping lookup receives `SettlementEvidenceReadError` with reason `busy`. The timed-out caller receives reason `timeout`. Settle the host promise after its I/O retires. Use cancellation and a service-side deadline so a remote query also terminates when its operator process exits. A late reply cannot authorize deletion.

If a purge reply is lost, retry the same command and revision through the same
journal. Reconciliation uses the saved cutoff even if newer work has completed.
Keep the stream's physical name bound to its original incarnation. Recreate
lost topology under a fresh generation. Administrative changes outside this
authority invalidate retention's concurrency guarantees.

### Watch a live stream's pressure

A live stream keeps every record until a purge removes it, and a full stream
refuses publishes with JetStream error 10077. Call `pressure(liveTopic)` on the
same operator to read how full the stream is and what a purge made now would
remove. It removes nothing. The result carries:

- `level`, the stream's stored bytes over its `max_bytes`, and `high`, which is
  true at or above the threshold;
- `purgeable`, the number of messages a `purge` call would remove now;
- `limit`, what stops that purge short of the last message: `none` when it
  would remove every message, `member` with the subscription whose
  acknowledgement floor holds the stream, `evidence` with the subscription
  whose settlements the host has not confirmed, `span` when only the
  1,024-sequence bound of one call stops it, or `unsubscribed` when the topic
  has no members, which `purge` refuses;
- `members`, each subscription's unsettled count, the messages after its
  acknowledgement floor.

When `high` is true, the call also logs one `flume.retention.stream_pressure`
line at error level through the `logger` option of the operator's fifth
argument, `ConsoleProbeLogger` by default. Set `pressureThreshold` in the same
options to a fraction above 0 and below 1 to report at another level than the
default 0.75. When the host's evidence read fails, including a `timeout` or
`busy` refusal, the call rejects with that failure. It first logs the same line
from the stream alone when the stream is high, with the failure's message as
`error` and without `purgeable`, `limit` and `members`.

Call `pressure` at least once a minute for each live topic. A live stream holds
about half of `liveBytes`, 384 MiB at the defaults. Under the reference
workloads, a message took 2,295 stored bytes for jobs and 1,685 for events, so
such a stream goes from 0.75 to full in about 7.3 minutes of jobs at 100
messages per second and 5.0 minutes of events at 200 per second. A one-minute
poll leaves about four minutes to act. Purge when the limit is `none` or
`span`, restore the named member's worker when it is `member`, check the
host's evidence for that member when it is `evidence`, and register a member
for the topic when it is `unsubscribed`, since `purge` refuses a topic without
one.

## Delivery gaps

A broadcast member reports `BrokerProbe.deliveryGap` when its live stream lost
events the member never received. Retention's purge stops at every declared
member's acknowledgement floor and live streams deny deletion, so a gap means an
administrative purge outside that guard. The report names the `stream` and
`durable` and a window `(after, through]` of stream sequences. `after` is the
last sequence the member received. In the first window after the consumer
binds, it is the durable's delivered position, which can include sequences
sent to an earlier process. `through` is the next sequence the member received,
or the stream's first retained sequence when the member stops. `missed` counts
the sequences in the window that the stream no longer holds. Only a broadcast
member's live deliveries are watched, so replay deliveries and competing
members report no gaps.
`LoggingBrokerProbe` logs the report as `flume.broker.delivery_gap` at `error`.

The member reads the stream's first sequence through
`$JS.API.STREAM.INFO.<live-stream>`, which the runtime permissions above
already include. Windows are checked one at a time, and windows that open while
a check is pending share the next read. A read that fails because the
connection is down or JetStream is unavailable or out of capacity is tried up
to five times, with a wait of 80 to 100% of the idle-heartbeat interval before
each retry. After the fifth failure, or after any other failure, `missed` is
`"unknown"`. A window also reports `"unknown"` when a wait ended between its
opening and its read, because an event lost in transit can be redelivered,
acknowledged and purged during the wait, and a count would include it. A stop
or a terminal end that interrupts a pending read reports that window as
`"unknown"`. The read at stop runs once and reports nothing when it fails.

These losses are not reported:

- events purged while the member's process is down, because the purge moves the
  durable's delivered position past them;
- an event delivered to the member and purged before its settlement;
- an event the server sent that the member never processed, because it was lost
  in transit or arrived while the consumer stopped, when it is purged after the
  read for its window and before its redelivery;
- events purged after the member's last delivery when the process crashes, when
  the consumer ends without a stop because its reconnect budget ran out or it
  failed terminally, or when the stream read at stop fails. `broker.close()`
  closes its connection while its consumers stop, so their stream reads at stop
  fail. Stop the Flume host before closing the broker, as
  [Run a worker](#run-a-worker) does.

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
`nack()` resolves when JetStream confirms the delayed negative acknowledgement
on the original delivery socket. The durable owns the retry schedule after
confirmation, including when the worker exits. If the NAK never reaches
JetStream, redelivery follows the fixed `ackWait` (30 seconds by default).
Losing the reply to an accepted NAK raises `SettlementUnconfirmedError` while
the durable keeps its accepted schedule. Repeated calls share their first result.
The first choice of ACK or NAK prevents a conflicting settlement on that delivery.
A closed binding, replaced socket or expired lease rejects a new settlement.
A delivery that fails while its binding stops is not reported through
`deliveryFailed`, whether `stop()` on the consumer's handle, `broker.close()`,
a managed replacement or a terminal end of the consumer started the stop. Its
record stays pending and returns after
`ackWait`. A Flume host still logs the refused acknowledgement as
`flume.ack_failed` at `warn`.

By default the first retry delay ranges from 500 to 1,000 ms. The nominal
interval doubles up to 100 seconds, with jitter sampled after capping it.
The subscription's `retryDelay` fields and revisioned synchronous `backoff`
hook tune the delay. Five broker deliveries are eligible by default. In the
single-node qualification, five consecutive handler failures took 20.170 seconds
from the first failure to confirmed parking and acknowledgement on delivery six.
The five sampled delays total 15.5 to 31 seconds before broker and handler time.
The same qualification with Redis's default native reclaim schedule took
153.956 seconds.

The registered durable allows 1,000 outstanding acknowledgements. A delayed
negative acknowledgement occupies one of those positions until redelivery and
settlement. With 999 outstanding, a fresh record was processed within a second.
At 1,000 with unread work, the adapter checks the durable after an empty pull,
reports `consumerStalled` with reason `max_ack_pending` and exposes the
subscription as `stalled`. Delivery resumes when the durable can make progress.

On retry exhaustion the worker parks through the delivery's original connection.
The adapter checks that the consumer still owns that connection before sending
to the member's declared parking subject. A refused park leaves the original
delivery pending.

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

<!-- snippet
import { NodeConnectionOptions } from "@nats-io/transport-node";
import { NatsStreamsBroker, NatsTopology } from "@joaofnds/flume-nats";

declare const topology: NatsTopology;
declare const runtimeConnection: NodeConnectionOptions;
-->
```ts
const broker = new NatsStreamsBroker({
  topology, nats: runtimeConnection,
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
A confirmed missing durable ends that subscription as `lost`.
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
With a finite native reconnect budget, the client closes once that budget runs out. By default the broker and its affected subscriptions then report a terminal outcome. Set `managedReplacement: {}` to enable bounded replacement after transient exhaustion. A host can also return `"reconnect"` from its synchronous `onConsumerEnded` callback when the observation has `recovery: "replace-connection"`. Check the reported reason and cause before returning a decision. Credential rejection or expiry requires an explicit reconnect decision, for example after refreshing credentials. An attached host returning `"stop"` ends the connection for every subscriber. When hosts alone authorize replacement, stopping the last consenting host cancels the pending redial.

<!-- snippet
import { NodeConnectionOptions } from "@nats-io/transport-node";
import { NatsStreamsBroker, NatsTopology } from "@joaofnds/flume-nats";

declare const topology: NatsTopology;
declare const runtimeConnection: NodeConnectionOptions;
-->
```ts
new NatsStreamsBroker({
  topology, nats: { ...runtimeConnection, maxReconnectAttempts: 3 },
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
through 30,000. Each native pull expires after at most twice that interval.
The adapter also caps its expiry at half the time remaining after the handler
deadline, settlement deadline and five-second scheduling margin. The native
heartbeat is half the resolved expiry. The lease must leave over one second for
the capped pull so the SDK can submit its minimum one-second request.
Smaller intervals shorten detection time and increase heartbeat and pull traffic.
Two missed native heartbeats end the finite pull and mark the subscription
stalled. Events the server sent to that pull during the stall stay pending and
return after `ackWait` (30 seconds by default), while events published after
the next pull opens arrive at once. A leader election can also interrupt a pull
while the socket stays connected. The broker probe reports `topology_unavailable` when the reader has
to wait for JetStream to verify its registered topology. Before issuing a new
live or replay pull, the reader verifies the stream and durable on the
authenticated socket. It retries temporary cluster unavailability, inspection
timeouts and exhausted control capacity, including on an idle subscription.
Confirmed deletion, incompatible registration or denied permission ends the
affected subscription. The old pull keeps its unfilled positions until its
native expiry or confirmed retirement.

A publish during a known disconnect is refused before entering the native
client queue. A publish already in flight can reach the stream before or after
the caller observes a timeout.

## Stream loss

When JetStream reports that an active subscription's durable or stream is missing,
the handle's `lifetime.terminal` resolves with `reason: "lost"`,
`scope: "subscription"`, and a `TopologyLostError` cause. Its consumer ends even if a handler is still running.
Other subscriptions whose resources survive can continue. A reconnect to an
intact registered durable retains its pending and unread positions. Reconcile
lost resources through the deployment owner before admitting work again.
A fresh worker has read-only access to the registered topology. Publishing to
an undeclared or missing partition cannot provision it.
A publish to a topic whose stream is gone rejects with `PublishRejectedError`
and reason `lost` once a stream lookup confirms the stream is missing.
A publish, or a read of a topic's record entry, that the server refuses for
permission rejects with `PublishRejectedError` and reason `permission`, carrying
the server's permissions violation as `cause`.

## Recover from a server loss

With three servers and three-replica streams, losing one server needs no
operator action to keep delivering. The remaining two servers elect a new
stream leader, and clients connected to them keep publishing and settling.
Until the new leader is elected, publishes to a stream the lost server led
can time out, and its subscriptions stop settling. In the JetStream workload
failover suite the live stream had a new leader 5 to 9 seconds after the
kill, and every subscription settled again within 37 seconds. That suite
kills the stream leader under load with every client connected to another
server, so a client that loses its own server under load is outside it.

To restore the cluster, open a JetStream manager on the administrator
connection from the provisioning example and follow these steps. They cover a
server that returns with its retained store. A server whose store or host is
lost, and its replacement by a new peer, are not covered.

1. Before you start the lost server, record `state.last_seq` from
   `streams.info(entry.stream)` for every entry in the deployment's
   registration (`registration.streams`), and `delivered.stream_seq` and
   `ack_floor.stream_seq` from
   `consumers.info(entry.stream.stream, entry.durable)` for every entry in
   `registration.consumers`. Each call answers with the current
   leader's view, which the survivors hold.
2. Start the lost server with its retained store.
3. Repeat the calls until every stream and durable has `cluster.leader` set
   and every entry in `cluster.replicas` reports `current`. The entries are
   the followers only, so with three replicas there are two, and one of them
   is the returned server. The JetStream workload failover suite runs steps 2
   to 4 after its workload settles. It starts the killed server, waits until
   the stream and every durable have a leader and two current followers, and
   checks that the stream's last sequence and each live durable's acknowledged
   floor equal the values from before the restart. It runs no producers
   during the restart, and a replica that stays behind has not been rehearsed.
4. Check that each sequence is the value you recorded, or higher where
   producers and workers ran during the restart.

Workers connected to the survivors keep running throughout. A stopped worker
can start once the survivors have elected a JetStream metadata leader and a
leader for each of the worker's durables. Until then `broker.connect()`
rejects with a timeout when the lost server led the metadata group, and
`flume.start()` rejects with a timeout or JetStream's "temporarily
unavailable" error (code 10008) while one of its durables has no leader.
Neither call retries, so create a new broker and worker and try again. In two
kills on a local three-server cluster, a new worker started 5 and 10 seconds
after the kill. To check for a metadata leader before you start workers, open
a JetStream manager with `jetstreamManager(admin)`, which rejects with a
timeout while the cluster has none. The producing application retries each
publish that failed with outcome `unknown` during the election from its host
outbox, as for the loss of two servers below.

Losing two of the three servers stops confirmation, so publishes fail with
`PublishOutcomeError`. A publish that was submitted and timed out has outcome
`unknown`, and it can still enter the stream once a majority returns. The
native broker control kills two servers, sees the remaining server leave a
publish unconfirmed, restarts both with their stores, and then finds that
publish in the stream and delivered to the durable. Restart the lost servers
with their retained stores, check the cluster as above, and retry each
`unknown` publish from the host outbox under its event ID, which can deliver
that event twice. Quorum loss is exercised only with the native client, so
recovering Flume's workloads from it is not qualified.

## Performance

Each logical subscription shares four execution slots per replica by default.
A finite JetStream pull reserves its requested slots before submission and
uses a fresh inbox on the verified socket. With one slot, a held handler
leaves subsequent records at the broker. Changing the worker or socket
preserves the charge until the callback returns. The registered
`execution.slots` setting accepts 1 through 16. A broker `concurrency`
setting must agree with an explicit member setting. When every slot holds
a handler that ignored cancellation, subscription health reports `stalled` and
the probe reports `execution_slots`. A replacement observes the same stall until
a held handler returns.

The adapter defaults the connection to `noAsyncTraces: true` (overridable via your
connection options) to skip the client's per-request stack capture. Confirmed publishes
keep their JetStream PubAck. Concurrent submissions share a socket write callback when the socket retains
bytes. Timed-out requests can share a subsequent protocol PING. Confirmed settlement adds a broker
round trip.

Run `bun run nx run @joaofnds/flume-nats:qualify:drain-heap` to measure
retained heap with a hung callback. Two fresh Node processes drive the built
drain and its two-slot delivery admission through an in-memory finite pull
source. After 50,000 warmup deliveries, one callback stays open in the held
run and completes in the control. Each process confirms 250,000 further
sequences in order and requires post-GC heap growth below 1 MiB. The
confirmation is generated by the in-memory source. The gate needs no server.

## Capabilities

The `@joaofnds/flume-tck` broker contract exercises `redelivery`,
`startFromBeginning`, `broadcast`, and `redrive`. Redrive uses the operator
credential to publish a retained envelope to the selected member's replay stream.

## License

Apache-2.0. See [LICENSE](LICENSE).
