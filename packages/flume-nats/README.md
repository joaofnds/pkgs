# @joaofnds/flume-nats

The NATS JetStream adapter for [Flume](../flume/README.md). It works on NATS 2.12.3 and
later, on one server or a cluster, with JetStream on.

```sh
bun add @joaofnds/flume @joaofnds/flume-nats @nats-io/transport-node @nats-io/jetstream
```

```ts
import { Flume } from "@joaofnds/flume";
import { natsBroker } from "@joaofnds/flume-nats";
import { usernamePasswordAuthenticator } from "@nats-io/transport-node";

const flume = new Flume({
  namespace: "billing",
  broker: natsBroker({
    servers: ["nats://nats-1:4222", "nats://nats-2:4222", "nats://nats-3:4222"],
    replicas: 3,
    authenticator: usernamePasswordAuthenticator("billing", "secret"),
  }),
});
```

The [Flume guide](../flume/README.md) covers topics, subscriptions, retries and
errors. This one covers what is different about NATS.

## Options

| Option | Default | What it sets |
| --- | --- | --- |
| `servers` | required | the cluster's URLs, all `nats:` or all `tls:`, without credentials |
| `replicas` | required | how many servers keep each event, 1 to 5 |
| `authenticator` | none | the credentials, from one of the authenticators of `@nats-io/transport-node` or a function of your own. One that throws or rejects while reconnecting is reported, and the last credentials it gave are tried again. A promise must settle within the server's `auth_timeout`, or that attempt is lost |
| `deduplication` | `false` | stores an event emitted twice with one id only once, within the topic's window |
| `probe` | logs to the console | hears connection events |

`replicas` applies when a topic is created. To change it later, set it on the instance
that runs `declare({ reconcile: true })`. That raises and lowers the topic's own stream.
The streams that hold parked and redriven events serve every service on the topic, so
their replicas only go up.

## Durability

A resolved `emit` survives a crash only as far as the replicas and the server's
settings make it.

| Setting | What a crash can lose |
| --- | --- |
| 3 replicas | nothing when one server dies, and up to two minutes of events when all lose power at once |
| 1 replica | up to two minutes of events when the host dies, since the server syncs its files that rarely |
| 1 replica, `sync_interval: always` | nothing on that host, at the cost of slower emits |
| `store_dir` on a disk that does not persist | everything on that server |

With three replicas, a topic takes no events while two of its servers are down. Emits
fail until one returns, and nothing already stored is lost.

## Storage

Events are kept on disk. A topic without `maxBytes` or `maxEntries` grows until its age
removes events, and one that nobody drains can fill the disk for the others. Set
`max_file_store` on the server, and `maxBytes` on the topics that could get there. A
full topic refuses new events and drops none.

## Permissions

A deploy step creates the streams and consumers, so it needs these rights. Every user
also needs to subscribe to `_INBOX.>`.

```
publish: ["$JS.API.>", "flume.>", "flume_topology.>"]
```

A service started with `flume.start({ declare: "verify" })` can run with fewer. All of
them need these reads.

```
"$JS.API.INFO"
"$JS.API.STREAM.INFO.*"
"$JS.API.STREAM.MSG.GET.*"
"$JS.API.CONSUMER.INFO.*.*"
"$JS.API.CONSUMER.LIST.*"
```

To emit `order.placed`, add one subject. A dot in a name becomes an underscore.

```
"flume.t.order_placed"
```

To handle `order.placed` as the subscription `charge-card` of `billing`, add these.

```
"$JS.API.CONSUMER.MSG.NEXT.*.billing__charge-card"
"$JS.ACK.*.billing__charge-card.>"
"flume.p.order_placed.billing.*"
"flume.r.order_placed.billing.*"
"$JS.API.STREAM.MSG.DELETE.flume__order_placed__park"
"flume_topology.losses.order_placed"
```

A broadcast subscription creates one consumer for each instance, so it needs these on
its topic, here `price.changed`.

```
"$JS.API.CONSUMER.*.flume__price_changed.*"
"$JS.API.CONSUMER.MSG.NEXT.flume__price_changed.*"
"$JS.ACK.flume__price_changed.>"
"flume_topology.losses.price_changed"
```

At least one running service must also remove a topic's old events, and that service
needs these.

```
"$JS.API.STREAM.PURGE.flume__order_placed"
"$JS.API.STREAM.PURGE.flume__order_placed__park"
"flume_topology.gaps.order_placed"
```

A service without these rights reports `sweep_failed` once for each topic, with reason
`permission`, and leaves the removal to the others. It asks again every five minutes, so
rights added later need no restart. If no service has them, nothing is removed at its age
and the streams keep growing.

An old instance that declares late can bring back what a deploy step retired. Every
running service deletes it again if it has the deploy step's rights. One that lacks them
reports `sweep_failed` once here too, which changes nothing for its events.

These rights do not keep services apart, since NATS grants them by stream. Every service
can read the events of any stream through `STREAM.MSG.GET`. One that handles a topic can
delete the messages that other subscriptions of it parked, and one with a broadcast
subscription can delete another's consumers on that topic. Give services that must not
reach each other's events separate NATS accounts, which share no topic.

## What it creates

| Name | Holds |
| --- | --- |
| stream `flume__order_placed` | the topic's events |
| stream `flume__order_placed__redrive` | parked events handed back |
| stream `flume__order_placed__park` | parked events |
| stream `flume_topology` | the record of every topic and subscription, and the gap counts |
| consumer `billing__charge-card` | one subscription's position |
| consumer `billing__charge-card__b__<instance>` | one instance's position in a broadcast subscription |

Read them freely. Purging a stream or deleting a consumer by hand loses events that
Flume cannot count.

## Reading a gap report

A gap counts events that left a topic before a subscription confirmed them.

| Cause | Meaning |
| --- | --- |
| `never-delivered` | they reached their age unread |
| `removed-while-pending` | they reached their age while being handled or retried |
| `unknown` | something else removed them, or a removal was interrupted, so the number is not known |

NATS tells how many events were removed but not which of them had been confirmed, so a
count here is `atMost`.

## Connection events

The default probe logs these to the console, each name after `flume.broker.`, as in
`flume.broker.disconnected`. To use your own logger, pass
`new LoggingBrokerProbe(logger)`.

| Level | Events |
| --- | --- |
| `error` | `disconnected`, `status_watch_failed` |
| `warn` | `dial_failed`, `authenticator_failed`, `abandoned_connection_failed` |
| `info` | `connected`, `reconnected` |

## License

Apache-2.0. See [LICENSE](LICENSE).
