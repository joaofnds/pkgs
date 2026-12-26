# @joaofnds/flume-test-support

Breaks a real broker on purpose and proves that Flume kept its promises. The
adapters' suites and the contract kit share it.

- `FaultProxy` cuts, stalls and drops traffic between a client and a server.
- `NatsCluster` runs three servers that a test can kill or pause, and
  `RedisReplication` a primary and a replica that it can pause.
- `DeliveryLedger` checks every confirmed emit against what its handlers did.
- The scenarios put the three together and run one fault from start to end.

The package is private and ships TypeScript with no build. It stays apart from
`@joaofnds/flume/testing`, which has no dependencies and no Node imports.

## FaultProxy

```ts
import { FaultProxy } from "@joaofnds/flume-test-support";
import { redisBroker } from "@joaofnds/flume-redis";

const proxy = await FaultProxy.start("redis://localhost:6379");
const broker = redisBroker({ url: proxy.url });
```

| Call | Effect |
| --- | --- |
| `stall()`, `stallOn(pattern)` | forwards nothing, from now or once a client sends the pattern |
| `resume()` | sends on what was held |
| `silence()` | drops traffic on the open connections, as a dead network path does |
| `stopReadingAfter(pattern)` | forwards the matching request and leaves unread what its connection sends next, so the client's socket fills up |
| `endAfter(pattern)` | does the same and closes its own side of the connection, which stays half open while the client cannot send the rest |
| `dropRepliesAfter(pattern)` | forwards the matching request and drops every reply on its connection from then on |
| `sever()` | closes the open connections |
| `refuseNew()`, `holdNew()`, `acceptNew()` | what a new connection gets |
| `retarget(url)` | sends new connections to another server |
| `lingerUpstreams()` | keeps the server's side open after a client leaves, as a server that has not noticed yet |
| `close()` | ends the proxy |

The proxy acts on its own connections, so several tests can share one server. To keep
a client away, call `refuseNew()` before `sever()`, or its redial gets through. `url`
holds no credentials, so pass those separately.

## Servers

`NatsCluster.start(composeFile, random)` starts three JetStream servers, `n1` to `n3`,
in a Docker project of their own, which ends when the cluster is disposed. Docker
publishes a restarted server on a new port, so read `url(server)` again after `start`.
A paused server keeps its connections and answers nothing until it is unpaused.

## DeliveryLedger

```ts
import { JsonCodec, SystemClock, SystemRandom } from "@joaofnds/flume";
import { DeliveryLedger, type StoredEvents } from "@joaofnds/flume-test-support";

async function checkOneCharge(storedEvents: StoredEvents, chargeId: string) {
  const ledger = new DeliveryLedger({
    clock: new SystemClock(),
    random: new SystemRandom(),
    storedEvents,
  });
  const app = ledger.instance({
    namespace: "billing",
    broker,
    codec: new JsonCodec(),
  });

  app.flume.topic("orders");
  const destination = app.subscribe({ topic: "orders", name: "charge" });
  await app.flume.start();

  await app.emit({ topic: "orders", key: "order-1" });
  ledger.observe({
    destination,
    key: "order-1",
    kind: "effect",
    recordId: chargeId,
  });

  await ledger.verify({ within: 5_000, quietFor: 250 });
  await app.flume.stop();
}
```

The ledger watches every delivery itself. A test adds what only it can see, a committed
effect or a parked record, through `observe`. `verify` waits until every confirmed emit
has one, then goes on checking for `quietFor`. What arrives in that time fails the run
when it breaks a rule, and changes nothing otherwise.

It judges by these rules.

- A confirmed emit must take effect once, or be parked once, at each subscription that
  existed before it. Each broadcast instance counts as its own subscription.
- An emit with an unknown outcome is owed once a handler receives its event, or once
  `storedEvents`, which reads the broker without Flume, finds it.
- A repeated delivery fails the run unless the broker held the event unsettled during a
  fault. Run each fault inside `ledger.duringFault(fault, run)`.
- `losesUnconfirmed: true` marks a fault that may lose events nobody confirmed, such as
  the death of a primary. The topic must then keep acknowledged events, since the ledger
  asks the broker which ones survived.
- `holdsSettled` tells which settlements outlived a fault that can lose some.

Use a different key for each emit, and subscribe before any traffic. The ledger cannot
follow a subscription that starts from retained events.

## Scenarios

Each takes a broker and the functions that break it, runs on the clock it is given, and
returns what it saw for the test to assert on. The control types in `src/` say what each
input must do.

| Scenario | What must hold |
| --- | --- |
| `deliveryEvidenceScenario` | an instance cut off mid-handler loses nothing, and another finishes its event |
| `faultUnderLoadScenario` | a fault among hundreds of emits and handlers loses and repeats no effect |
| `pausedHolderScenario` | an instance paused past its lease finds its event taken by another and stops extending it |
| `pausedBroadcastScenario` | a broadcast instance paused past its position's life starts a new one and reports the gap |
| `revokedSubscriptionScenario` | losing the rights to one topic ends that subscription alone |
| `deletedTopologyScenario` | a topic deleted by hand ends its subscription as lost, with a gap |
| `failoverScenario` | a replica that takes over holds every confirmed emit and delivers what was running |
| `longOutageScenario` | an instance keeps no memory of the emits it refuses while the broker is away |
| `outageBufferScenario` | with an outage buffer, each event emitted while the broker is away is stored and handled |

Where a fault interrupts a handler, the settle time must exceed `leaseMs`, since that
event comes back only after its lease ends. A broker drops a silent broadcast position after three leases,
so a fault that must keep one has to end sooner.

`faultUnderLoadScenario` hands its fault the emits and acknowledgements that await an
answer, because a cut between two requests loses nothing and proves nothing.
`severInFlight` waits for some of both before it cuts.

`longOutageScenario` measures heap growth from its second sample on, because code that
runs for the first time in the outage grows the heap too.

All but the paused-broadcast, deleted-topology and outage-buffer scenarios end only when
the broker itself shows no delivery pending. A client can report an acknowledgement the broker never
took.

## License

Apache-2.0. See [LICENSE](../../LICENSE).
