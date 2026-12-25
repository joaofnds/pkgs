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
| `authenticator` | none | the credentials, see [Credentials](#credentials) |
| `deduplication` | `false` | stores an event emitted twice with one id only once, within the topic's window |
| `probe` | logs to the console | hears connection events |

`replicas` applies when a topic is created. To change it later, set it on the instance
that runs `declare({ reconcile: true })`. That raises and lowers the topic's own stream.
The streams that hold parked and redriven events serve every service on the topic, so
their replicas only go up.

A server outside a cluster keeps one replica, so a `start()` that creates a topic or a
competing subscription there rejects with an `InvalidFlumeConfigurationError` when you ask
it for more. A cluster with fewer servers than `replicas` refuses them with a
`TopologyWriteRefusedError` whose `reason` is `unavailable`, until you add servers or ask
for fewer. For a topic that exists already, a different `replicas` is reported as drift.

### Credentials

`authenticator` takes one of the authenticators of `@nats-io/transport-node`, a function
of your own, or a list of either. Flume calls it again for every connection, so it can
return a new token each time. A promise must settle within the server's `auth_timeout`,
or that attempt is lost. When it throws or rejects while Flume reconnects,
`authenticator_failed` is logged and the last credentials it gave are tried again.

With `tls:` servers whose certificate comes from a private authority, start the process
with `NODE_EXTRA_CA_CERTS` set to that authority's file. There is no option for a client
certificate.

## Server

`start()` rejects at once with one of these when a server cannot carry Flume, and keeps
trying to connect after any other failure.

| Error | What to change |
| --- | --- |
| `UnsupportedNatsServerError` | The server is older than 2.12.3, or runs 2.12.14 or 2.14.4 in a cluster, where those releases can lose a topic. Upgrade every server. |
| `MaxPayloadTooSmallError` | Raise the server's `max_payload` to the `required` bytes it names. |
| `DialFailedError` | The server refused the credentials, or their user may not use JetStream. Its `cause` is the server's answer. |

Flume checks the version and `max_payload` at `start()` only, and only on the server it
reached. Keep every server of a cluster on the same release and settings.

A server that returns to its cluster can deny for about a second what was created while
it was away. An instance that starts through it in that second can report such a topic as
lost, and starts normally when you restart it.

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
| `unknown` | something else removed them, such as a purge by hand, so the number is not known |

NATS tells how many events were removed but not which of them had been confirmed, so a
count here is `atMost`. A removal that was interrupted is finished by a later one and
counted the same way. Only the count of parked events it removed is then `unknown`.

## Connection events

The default probe logs these to the console, each name after `flume.broker.`, as in
`flume.broker.disconnected`. To use your own logger, pass
`new LoggingBrokerProbe(logger)`.

| Level | Event | Meaning | Response |
| --- | --- | --- | --- |
| `error` | `disconnected` | The connection to the server was lost. | Flume reconnects by itself. Look at the servers if no `reconnected` follows. |
| `error` | `status_watch_failed` | Flume can no longer tell whether it is connected, so it refuses every emit. | Restart the instance. |
| `warn` | `dial_failed` | An attempt to connect failed. While reconnecting, only a server's refusal is logged, once for each new `error`. | Flume keeps trying. Read the `error`, since a wrong address or a changed password never clears by itself. |
| `warn` | `authenticator_failed` | The `authenticator` threw or rejected, so Flume tried the last credentials it gave. | Read the `error`, and fix the place the credentials come from. |
| `warn` | `abandoned_connection_failed` | A connection that opened after `start()` had given up could not be closed. | None. The server closes it when the process ends. |
| `info` | `connected`, `reconnected` | The connection is open. | None. |

## License

Apache-2.0. See [LICENSE](LICENSE).
