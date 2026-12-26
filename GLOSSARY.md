# Glossary

Domain terms as used across this repo's packages, conversation, code, and tests.
Each entry names the authoritative source where one exists. Add terms as they are
settled; a term with two meanings is a modeling question for João, not a silent
choice.

## Messaging core (flume)

- **ack** is the broker call that settles a delivered message as done and removes it
  from the pending set (Redis: XACK). Port: `DeliveredMessage.ack()`.
- **ack failure** means the delivery's acknowledgement could not be confirmed. The
  broker may already have applied an acknowledgement whose reply was lost.
  The worker reports the failure through `Probe.ackFailed`. A later delivery
  can repeat an effect that already succeeded. A failed hand back and a failed
  lease extension have their own reports, `Probe.handBackFailed` and
  `Probe.leaseExtensionFailed`.
- **hand back** returns a delivery to the broker unsettled, counting the
  attempt, so a reader can take it again once an optional delay passes:
  `XCLAIM ... IDLE <idle> JUSTID` on Redis, `nak()` on JetStream. Port:
  `DeliveredMessage.nack()`.
- **at-least-once** is the delivery guarantee that a message is processed at least once
  or its loss is reported. It may be processed more than once, so handlers are expected
  to be idempotent. Two losses go unreported, because nothing that runs sees them: what
  a broker loses in a crash or a failover, and the broadcast events a crashed instance
  had not finished. Removing events from a stream by hand is outside the guarantee, and
  only part of it shows as a gap.
- **typed topic** is a topic a service names together with the check for its payload, its
  `parse`. An emit has to fit the type that check returns, and a handler gets the payload
  only once the check accepts it. A topic named by its string alone has no check, so
  nothing is known about its payload. The check is in each service's code and never on the
  server.
- **fresh delivery** is a first read (`XREADGROUP >`). Its `deliveryCount` is 1 by
  definition, with no broker round-trip.
- **redelivery / reclaim** is a delivery returning to a reader once it has been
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
- **parking (dead-letter)** means storing an event a subscription gave up on apart from
  its topic, under that subscription, before settling the original. A subscription gives
  up when the attempts run out, the handler says the failure is permanent, the topic's
  `parse` refuses the payload, the event passes its retry deadline, or the event cannot
  be read. A broadcast event is never
  parked. It is dropped and reported.
- **redrive** means asking the subscriber that parked an event to process it
  again under its original event identity. One redrive can yield more than one
  physical delivery if publication is uncertain.
- **parking retention** is how long a parked event stays available for redrive, 14
  days unless the subscription declares another age. After it the event is removed
  and counted.
- **competing / broadcast** are the two forms of `DeliveryMode`. Competing instances
  share one position and split the work. Each broadcast instance has a position of its
  own and sees every event.
- **instance** is one running Flume in a service. It draws its own random id
  at construction, and a broker serves the one instance it was built for. A
  broadcast subscription keeps one broker position per instance.
- **lease** is how long a delivery stays with an instance that has stopped extending it
  before the broker hands it out again. A running handler's lease is extended until the
  handler ends or passes its deadline. A crashed instance's delivery moves once the lease
  ends, and a hung handler's once its deadline passes.
- **subscription name** identifies the handler within its service namespace and
  topic. The delivery mode and any broadcast instance identify the durable
  broker position.
- **position** is how far a subscription has got through its topic. The broker keeps
  it, as a consumer group on Redis and a durable consumer on JetStream, so a
  subscription goes on from there after a restart. Competing instances share one, and
  each broadcast instance has its own.
- **logical event ID** is the producer namespace and the ID assigned to the
  event. A new broker position can deliver the same logical event after a retry or a
  redrive.
- **deduplication window** is how long a topic remembers an event's logical
  event ID after a publish, so that publishing the same event again within it
  stores nothing new. It applies only where the producer turns publish
  deduplication on, which is off by default. The topic's owner declares it, from 1 second to 1 day and
  at most the topic's age. It defaults to 2 minutes, or to the age when that is
  shorter.
- **outage buffer** is where an instance keeps, in memory, the events an outage stops it
  from storing, until the server takes them or their time is up. They are lost when the
  process ends. It is off unless the service turns it on.
- **topology** is every topic and subscription that services have declared on a server.
- **record entry** is what the server holds about one topic or subscription: its
  settings, a topic's owner, and whether it is active or retired. Where it differs from
  the settings in code, the entry decides and the difference is reported as drift.
- **retire** ends a topic or subscription for good. A subscription is retired
  from its namespace once no deploy registers it, and a topic only by its owner
  once each of its subscriptions is retired. The broker resources are deleted
  and the record entry stays behind as a tombstone.
- **tombstone** is a record entry in the retired state. It keeps the settings,
  owner and first-declared time it had, so an instance of an earlier version
  that still registers the name ends it as retired instead of creating it again.
- **retained start** places a new competing subscription's position at the oldest
  message a window topic still holds, so it reads what was published before it
  existed. Without it a subscription starts at the messages published after its
  first declaration.

## Deployment

- **failover** is the promotion of a replica in place of a primary that stopped
  serving. On Redis the adapter supports one only behind a fixed endpoint. Finding
  the new primary through Sentinel is not supported.
- **fixed endpoint** is the address the adapter connects to across a failover.
  Before the replica is promoted it closes every connection it carries to the
  old primary and refuses new ones, then it forwards new connections to the new
  primary, so the adapter reaches the new primary by reconnecting. The endpoint
  and its connection cut belong to the deployment, not to flume.

## Observability

- **subscription state** is what `status()` shows for a subscription. It is starting
  from its registration until it reads, or waiting, with its reason, while its topic has
  no owner or the server refuses its position. It is running while it reads, including
  while its reads fail or its connection is down. It is stopping while a stop request ends
  it, stopped once that has ended it, and terminal, with its cause, once it has ended
  on its own.
- **lag** is how many events of a topic the broker has not yet sent to a subscription.
  An event that was sent and is not settled yet is no part of it.
- **delivery gap** means events that left a topic before a subscription confirmed
  them. Its cause says whether they were never delivered or were removed while pending,
  or is `unknown` when something outside flume removed them or a removal was
  interrupted. The count is exact, an upper bound, or unknown.
