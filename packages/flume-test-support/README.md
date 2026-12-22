# @joaofnds/flume-test-support

Fault support for the flume suites:

- `FaultProxy`, a TCP proxy in front of a suite's shared test server. It acts on
  its own connections only, so brokers connected straight to the server are
  untouched.
- `DeliveryLedger`, which reconciles confirmed publishes against independently observed
  effects or retained parking for each entitled subscription.
- `NatsCluster`, three JetStream servers in a Docker Compose project of their own,
  which a test can pause, stop and start one at a time.

It is a private, source-only, test-time package. It ships TypeScript and is never
built, and production code never imports it. A consuming package adds it as a
workspace dev dependency. Bun loads its TypeScript source directly.

It is kept apart from `@joaofnds/flume/testing` because that entry point is
published from a dependency-free, runtime-neutral core, while the proxy needs
`node:net`.

## FaultProxy

```ts
const proxy = await FaultProxy.start("redis://localhost:6381");
const broker = redisBroker({ url: proxy.url });

proxy.stallOn("XREADGROUP"); // stop forwarding once a client sends this
proxy.stall();               // stop forwarding now, as a paused process's connections look
proxy.resume();              // flush what was held and forward again
proxy.silence();             // pass nothing on today's connections, as a dead network path does
proxy.sever();               // close every live connection
proxy.refuseNew();           // keep the port, close each new connection
proxy.holdNew();             // accept each new connection and never answer it
proxy.acceptNew();
proxy.retarget(url);         // dial new connections to a server that moved to another port
proxy.close();
```

`url` carries only the upstream's scheme, with the proxy's own host and port. It
drops credentials, a path such as a Redis database index, and a query, so pass
those to the client separately.

`stallOn(pattern)` matches case-insensitive request bytes. Once any client
matches, the proxy holds traffic in both directions across all of its current
and subsequent connections until `resume()`. `sever()` closes current
connections and leaves a stall armed.

To lose a reply while the request can still reach the server, use
`const dropped = proxy.dropRepliesAfter(pattern)` before sending. The first
connection with a matching request keeps forwarding writes and drops subsequent
reply bytes on that connection. Other connections continue normally.
`await dropped` observes the first discarded reply bytes. `resume()` allows
future replies through. Already discarded bytes cannot be recovered.

`refuseNew()` followed by `sever()` is how a suite makes a client spend its
reconnect budget. Refuse first, so a redial cannot be forwarded if the test
awaits anything between the two calls. The proxy keeps its listener open while
refusing, so the client's redials are closed by the proxy rather than refused by
whatever process binds the freed port next.

## NatsCluster

```ts
await using cluster = await NatsCluster.start(
  "/abs/path/flume-nats/cluster.yaml",
  new SystemRandom(),
);
const nc = await connect({ servers: await cluster.url("n2"), noRandomize: true });

await cluster.pause("n2");   // freeze the server, connections and all
await cluster.unpause("n2");
await cluster.stop("n3");    // stop the server, keeping its store
await cluster.start("n3");   // start it again and wait until it is healthy
```

The compose file is the caller's. `packages/flume-nats/cluster.yaml` runs the
servers `n1`, `n2` and `n3` from the image and the users of that package's
single test server. Each start runs a new project with its own name, so suites
can run clusters side by side, and disposing it removes its containers and
network.

Docker publishes a started server on a new host port, so read `url(server)` again
after `start`. A paused server holds every reply until it is unpaused, which is how
a test makes a replica fall behind and then serve again from what it had.

## DeliveryLedger

```ts
const ledger = new DeliveryLedger({ clock, random, storedEvents });
const app = ledger.instance({ namespace: "ns", broker: brokerFor, codec });
const destination = app.subscribe(
  { topic: "orders", name: "charge" },
  { handler: chargeHandler },
);
await app.flume.start();

try {
  await app.emit({ topic: "orders", key: "order-1" });
  const receipt = await readCommittedCharge("order-1");
  ledger.observe({
    destination,
    key: "order-1",
    kind: "effect",
    recordId: receipt.id,
  });
  await ledger.verify({ within: 5000, quietFor: 250 });
} finally {
  await app.flume.stop();
}
```

The ledger reserves each `(topic, key)` before publishing. Use a distinct
fixture key for each operation. A successful publish is `confirmed`. A
`PublishRefusedError` is recorded as `refused` and a `PublishRejectedError` as
`rejected`. Every other failure, a `PublishUnknownError` among them, is
`unknown`, and an `unknown` publish whose event the broker read in
`storedEvents` finds is `found`. The write can still land after a read that
found nothing, so a later delivery of its event makes it `found` too, and
`verify` reads the broker about it again. With `within: 0` it judges the
evidence as it stands and reads nothing. Until the publish and that read settle,
it is `pending`. The fixture may supply `classifyFailure` on an emit when it has
independent evidence for a classification. `outcome({ topic, key })` exposes the
result.

`broker` is the broker factory a `Flume` takes, and the ledger observes the
deliveries of every broker it builds. Every instance the ledger builds runs on the ledger's clock and random source.
`verify` measures `within` and `quietFor` on that clock too, so with a fake clock
the test advances it to reach either bound.

The default fixture emits a plain object containing `ledgerTopic` and
`ledgerKey`. For a custom codec, pass `{ payload }` as the third argument to
`app.emit`. Decode that payload to an object with the same topic and key so the
ledger can correlate it with observations.

Competing instances share one entitlement. Each broadcast instance has one of
its own, named by its `instanceId`, so an instance started in place of another
is owed only what is emitted after it registers. The first registration of a
subscription sets where its entitlement begins, and a delivery of an event
emitted before it fails the run with `no-entitlement`, so the ledger cannot
check a subscription that starts `from: "retained"`. Start every instance before
sending traffic to it. While an emit on a topic is pending or unknown,
`subscribe` refuses a new subscription there, because nobody can tell which side
of its beginning the event is on.

Use an independent reader to call `observe` with a committed effect receipt or a
retained parking record. Stable record IDs let the same record be reread after a
restart. The ledger tracks broker deliveries independently of that evidence.
A handler return, an acknowledgement, or a probe event alone leaves the effect
unchecked. `quietFor` must leave time before the deadline to observe completion and
cover the fixture's possible delayed duplicate delivery. `counts(destination, key)`
reports each category.

A repeated delivery fails the run unless a fault explains it. Run the fault through
the ledger, and end it once the broker serves again:

```ts
await ledger.duringFault({}, async () => {
  await server.stop();
  await server.start();
});
```

An event the broker held unsettled at some moment of the fault may come again, and
once more after it. One it settled before the fault may not, and neither may one it
both delivered and settled while the fault ran, because it confirmed that settlement.
A fault that costs confirmed settlements, such as a failover to a replica that lags,
says which ones survived through `holdsSettled(destination, key)`. Distinct committed
receipts for one event fail the run whatever the fault.

`storedEvents` reads the broker apart from flume. When a publish fails with an
unknown outcome, the ledger asks it whether the event was stored, and counts a
stored event as one that must reach its effect. A delivery shows that the event was
stored as well, even when the broker holds it no longer, since a topic may delete what
every subscription acknowledged.

A broker that loses an event it never confirmed breaks no promise. Where the fault can
do that, as a primary that dies before its replica holds the event does, run it with
`losesUnconfirmed: true`. An emit not yet confirmed when the fault began, or started
while it ran, may then be lost. One the broker does not hold is owed to no subscription, even
after one of them handled it, and the ledger reads the broker again after each delivery
to tell. The topic must keep acknowledged events for that read to mean anything. When
that read fails, `verify` fails with the problem `unsettled-outcome`.

## Fault scenarios

`deliveryEvidenceScenario`, `faultUnderLoadScenario`, `pausedHolderScenario`,
`pausedBroadcastScenario`, `revokedSubscriptionScenario`,
`deletedTopologyScenario`, `failoverScenario` and `longOutageScenario` run a
whole fault against an adapter and check it with a `DeliveryLedger`. The adapter supplies
the broker and the fault, so each adapter's suite names the variants it runs and
every runtime runs the same ones.

A client can report an acknowledgement the broker never took, and the ledger, which
sees only the client, would believe it. So all but the paused-broadcast and
deleted-topology scenarios also take `pending`, which reads the broker apart from
flume, and end only once it counts no delivery pending.

The fault-under-load, paused-broadcast, failover and long outage scenarios also
run a broadcast subscription and take `positions`, which reads whether the
broker holds an instance's broadcast position. flume creates a removed position
again, so only the broker can tell that a live instance kept its own.

Each scenario runs its ledger, its instances and every wait on the `clock` and
`random` it is given. An adapter's suite passes the system clock. A test on the fake
broker passes a `FakeClock` and advances it, so a run of minutes ends in
milliseconds.

```ts
const evidence = await deliveryEvidenceScenario({
  clock,
  random,
  topic,
  leaseMs: 5_000,
  settleWithinMs: 15_000,
  interruptBeforeAck: true,
  storedEvents,
  pending,
  broker: (phase) => redisBroker({ url: phase === "initial" ? proxy.url : url }),
  cut: async () => {
    proxy.refuseNew();
    proxy.sever();
  },
});
// evidence.interrupted: { deliveries: 2, effects: 1, parking: 0 }
```

The evidence scenario settles a normal and a poisoned event, cuts the first
instance off, and starts another on the restart broker. With
`interruptBeforeAck` the cut lands while a third event's handler runs, so that
event must come again and take effect once. `settleWithinMs` must then exceed
the lease, since the event comes again only once its lease ends.

```ts
const evidence = await faultUnderLoadScenario({
  clock,
  random,
  topic,
  leaseMs: 5_000,
  deliverWithinMs: 20_000,
  confirmAgainWithinMs: 15_000,
  broker: redisBroker({ url: proxy.url }),
  storedEvents,
  pending,
  positions,
  fault: async (requests) => {
    proxy.refuseNew();
    await severInFlight({ proxy, requests, clock });
    await elapsed(2_000, clock);
    proxy.acceptNew();
  },
});
```

The fault-under-load scenario emits every few milliseconds, runs `fault` once
several handlers run, and requires an emit confirmed after it within
`confirmAgainWithinMs` and every confirmed emit taking effect once within
`deliverWithinMs`, which must exceed the lease. A connection cut between two
requests loses nothing, so the scenario hands the fault `requests`, the emits
and the acknowledgements waiting on an answer. `severInFlight` stops the proxy's
traffic, waits until several of both wait, and closes the connections. A fault
that breaks the broker itself stalls the proxy first and calls `untilInFlight`.
The scenario's competing subscription has a handler that writes to an
`EffectJournal`, one record per key with an id of its own, so a journal that
writes twice fails the run with `multiple-effects`. The fault resolves once the
broker serves again, and only then does the ledger ask `storedEvents` about a
publish whose outcome came back unknown, since a stopped server or a stream with
no leader serves no reads. A broadcast subscription runs beside it, and the run
fails with `ReportedGapError` when `status().gaps` counts any message for
either, which is how a broadcast position removed while its instance lived
shows: flume recreates the position, so no confirmed emit goes missing. A fault
that keeps the instance off the broker past the broadcast threshold, three
leases, removes the position by design, so such a test sets a lease long enough
to keep the threshold past the fault. `evidence.connectedStates` lists each
value `status()` gave for `connected`, in the order it changed, so a blip reads
`[true, false, true]`.

```ts
const evidence = await pausedHolderScenario({
  clock,
  random,
  topic,
  leaseMs: 5_000,
  settleWithinMs: 15_000,
  storedEvents,
  pending,
  broker: (role) => redisBroker({ url: role === "paused" ? proxy.url : url }),
  pause: async () => proxy.stall(),
  resume: async () => proxy.resume(),
});
// evidence.held: { deliveries: 2, effects: 1, parking: 0 }
// evidence.extensionsOnceFenced: ["fenced"]
```

The paused-holder scenario pauses an instance past its lease while its handler
holds an event, waits for another instance to take the event to its effect, and
resumes the paused one. The paused instance must find the delivery fenced and
acknowledge it once its handler succeeds. That handler runs for two extension
intervals more, so `evidence.extensionsOnceFenced` also shows whether a fenced
holder goes on extending. `evidence.acknowledgements` and `evidence.handBacks` count
how often the paused instance settled the event each way. `settleWithinMs` bounds
each step and must exceed the lease.

The paused-broadcast scenario runs a live and a paused instance on one
broadcast subscription, pauses the second until `positions` no longer shows its
position, and resumes it. The paused instance must create its position again,
the subscription must report a gap of unknown size, and an event emitted
afterwards must take effect at both instances. `removedWithinMs` must allow for
the broadcast threshold, three leases, and the topic keeps a minute of messages
so the live instance sweeps it every 6 s.

The revoked-subscription scenario runs one instance with a subscription on each
of `topics.revoked` and `topics.kept`, and `revoke` takes away the instance's
rights to the first topic's resources while it runs. The revoked subscription
must end, and `evidence.revoked.state` carries the cause it ended with. The
kept one must stay running and take an event emitted afterwards.

The deleted-topology scenario runs a subscription until it takes an event, and
`deleteTopology` deletes the topic's stream and the subscription's group apart
from flume. The subscription must end as lost and report a gap of unknown size.

The failover scenario checks what survives when a broker loses its primary and a
replica that had stopped replicating takes over. A holder and a claimant run one
subscription, each through its own endpoint, while the claimant emits all the
time. The run stops replication while the holder's handler holds an event, stalls
the holder, waits for the claimant to take the event to its effect, and calls
`failover`. The replica must still show the event as the holder's by then, or the
run fails. The new primary must deliver the event again within a lease, and only
then does the holder resume, so the new primary answers its extensions.
`evidence.extensionsAfterFailover` lists what they found while its handler ran for
two extension intervals more. `settledOnReplica` reads which events the replica held
settled when it stopped replicating, and the run fails when one of them is delivered
again. It also fails when the new primary lacks an emit the old one confirmed, and
when the claimant's broadcast position is gone by the end. The run waits for that end
until the holder has had what it takes to delete the position by mistake: two
observations of it on the new primary, the dead-position threshold apart, and the time
to act on them. The broker must
confirm an emit only once the replica has it, as
`redisBroker({ confirm: { replicas: 1 } })` does. `settleWithinMs` bounds every
other wait for a step and must exceed the lease.

The long outage scenario checks that an instance keeps nothing of the emits it
refuses while its broker is unreachable, and goes on consuming afterwards. It fills
every slot of a subscription, leaves as many events waiting at the broker, calls
`cut`, and emits a full publish window each second for `outageMs`, which must be a
whole number of sample periods and at least three. The run reads
`heapAfterCollection` at the end of each `sampleEveryMs`, a whole number of seconds,
and `evidence.keptPerRefusedEmitBytes` holds how much the heap grew for each emit
between the second reading and the last. `evidence.outageOutcomes` counts how those
emits settled, and one that was stored fails the run. After `restore`, the broker
must confirm an emit, that event and every one confirmed before the outage must take
effect, and the broker must still hold the broadcast position, so the lease must keep
the broadcast threshold, three leases, past the outage.

Each returns what it saw, so the test asserts outside any `finally`. When the
run fails and stopping it fails too, both reject together in an
`AggregateError`.
