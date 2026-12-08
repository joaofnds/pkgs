# Glossary

Domain terms as used across this repo's packages, conversation, code, and tests.
Each entry names the authoritative source where one exists. Add terms as they are
settled; a term with two meanings is a modeling question for João, not a silent
choice.

## Messaging core (flume)

- **ack** — the broker call that settles a delivered message as done and removes it
  from the pending set (Redis: XACK). Port: `DeliveredMessage.ack()`.
- **ack failure** means the delivery's settlement could not be confirmed. The
  broker may already have applied an acknowledgement whose reply was lost.
  The worker reports the failure through `Probe.ackFailed`. A later delivery
  can repeat an effect that already succeeded.
- **hand back** returns a delivery to the broker unsettled, counting the
  attempt, so a reader can take it again once an optional delay passes:
  `XCLAIM ... IDLE <idle> JUSTID` on Redis, `nak()` on JetStream. Port:
  `DeliveredMessage.nack()`.
- **at-least-once** — the delivery guarantee: a message may be delivered and
  processed more than once, never silently dropped. Handlers are expected to be
  idempotent.
- **fresh delivery** — a first read (`XREADGROUP >`); `deliveryCount` is 1 by
  definition, with no broker round-trip.
- **redelivery / reclaim** — a delivery returning to a reader once it has been
  idle for the lease (Redis: a read cycle claims it with `XCLAIM`) or after
  `ack_wait` (JetStream). The broker supplies the authoritative `deliveryCount`.
  Retry *policy* is the core's; retry *mechanics* are the adapter's.
- **retry budget / exhaustion** counts broker deliveries eligible for a handler
  attempt. A broker can increment the count before a handler starts. When the
  delivery count exceeds `maxAttempts`, the worker parks the original without
  invoking the handler on that delivery.
- **stop request**: the host asking for its subscriptions to end, through `stop()`. A
  subscription that ends without one has ended on its own, and is reported through
  `subscriptionEnded`.
- **terminal state**: what the host can observe and act on when a subscription has
  ended without a stop request: `status()` shows it terminal with its cause.
- **dead-letter (DLQ)** means storing an exhausted message in the subscription's
  parking destination before settling the original. Broadcast parking is scoped
  to the instance that exhausted its attempts.
- **redrive** means asking the subscriber that parked an event to process it
  again under its original event identity. One replay request can yield more
  than one physical delivery if publication is uncertain.
- **parking retention** is how long a parked event stays available for redrive.
  Unset, it stays until the owner removes it. An owner-set retention removes it
  after that age, and a removed event can no longer be redriven.
- **competing / broadcast** — `DeliveryMode`: one shared consumer group splitting
  work, versus a per-instance group so every instance sees every event.
- **instance** is one running Flume in a service. It draws its own random id
  at construction, and a broker serves the one instance it was built for. A
  broadcast subscription keeps one broker position per instance.
- **lease** is how long a delivery stays with the instance that received it
  before the broker hands it out again. A handler that crashes or hangs gives
  its delivery back only when the lease ends.
- **subscription name** identifies the handler within its service namespace and
  topic. The delivery mode and any broadcast instance identify the durable
  broker position.
- **logical event ID** is the producer namespace and the ID assigned to the
  event. A new broker position can deliver the same logical event after retry or
  replay.
- **deduplication window** is how long a topic remembers an event's logical
  event ID after a publish, so that publishing the same event again within it
  stores nothing new. It applies only where the producer turns publish
  deduplication on, which is off by default. The topic's owner declares it, from 1 second to 1 day and
  at most the topic's age. It defaults to 2 minutes, or to the age when that is
  shorter.
- **retire** ends a topic or subscription for good. A subscription is retired
  from its namespace once no deploy registers it, and a topic only by its owner
  once each of its subscriptions is retired. The broker resources are deleted
  and the record entry stays behind as a tombstone.
- **tombstone** is a record entry in the retired state. It keeps the settings,
  owner and first-declared time it had, so an instance of an earlier version
  that still registers the name ends it as retired instead of creating it again.
- **retained start** places a new subscription's position at the oldest message
  a window topic still holds, so it reads what was published before it existed.
  Without it a subscription starts at the messages published after its first
  declaration.

## Deployment

- **failover** is the promotion of a replica in place of a primary that stopped
  serving. On Redis the adapter supports one only behind a fixed endpoint
  (doc-79, Redis deployment). Finding the new primary through Sentinel is not
  supported.
- **fixed endpoint** is the address the adapter connects to across a failover.
  Before the replica is promoted it closes every connection it carries to the
  old primary and refuses new ones, then it forwards new connections to the new
  primary, so the adapter reaches the new primary by reconnecting. The endpoint
  and its connection cut belong to the deployment, not to flume.

## Observability

- **Probe (core)** — the business-event port: published, publishFailed, handled,
  failed, parked, parkFailed, parkedExpired, dropped, gap, topologyDrift,
  topologyRereadFailed, readFailed, subscriptionEnded, ackFailed and sweepFailed.
  Guarded intrinsically (`GuardedProbe`); best-effort, never load-bearing.
- **BrokerProbe (adapter)** — each adapter's operational port: its connection
  events and, on Redis, `memoryUnbounded`, `nodeSizeUnknown` and
  `confirmUnreachable`. It reports no reclaim, health check or stall. Kept off
  the core Probe so broker mechanics never leak through the hexagonal port.
- **symptom vs cause** — the log-level rule (`ProbeLogger` TSDoc,
  `.boris/CONTEXT.md`): a member reporting impact is a symptom and logs at
  `error`; a cause flume works around on its own may log at `warn` only when its
  impact reaches an error-level symptom event on a path nameable in the source.
- **subscription state** — what `status()` shows for a subscription: starting
  from its registration until it reads; running while it reads, including while
  its reads fail or its connection is down; stopping while a stop request ends
  it; stopped once a stop request has ended it; terminal once it has ended on its
  own, with its cause.
- **delivery gap** means events that left a subscription's stream before the
  subscription received them, while it held none of them pending. A report
  gives a window of stream positions and how many events in it were lost, or
  `unknown` when the count cannot be trusted. Each adapter's README, under
  Delivery gaps, says which subscriptions it checks and when, how it bounds the
  window, and which losses it cannot see.

## Testing

- **TCK / contract suite** — `@joaofnds/flume-tck`'s `brokerContractTests`: the
  cross-adapter port contract, run by each adapter against its real backend,
  asserting observable behavior only (no backend introspection, no fault
  injection). Behavior needing a fault seam is pinned outside it, in the core
  suite or in an adapter's own suite through `@joaofnds/flume-test-support`.
- **deliverFresh / redeliver** — `FakeBroker`'s two distinct drivers, kept
  separate because the Redis adapter cannot honor "count accurate on every
  delivery".
