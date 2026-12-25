# @joaofnds/flume-redis

The Redis Streams adapter for [Flume](../flume/README.md). It works on Redis and
Valkey 7.2 and later, and sends plain commands only, so the server runs no Lua.

```sh
bun add @joaofnds/flume @joaofnds/flume-redis redis
```

```ts
import { Flume } from "@joaofnds/flume";
import { redisBroker } from "@joaofnds/flume-redis";

const flume = new Flume({
  namespace: "billing",
  broker: redisBroker({ url: "redis://billing:secret@localhost:6379" }),
});
```

The [Flume guide](../flume/README.md) covers topics, subscriptions, retries and
errors. This one covers what is different about Redis.

## Options

| Option | Default | What it sets |
| --- | --- | --- |
| `url` | required | a `redis:`, `rediss:` or `unix:` URL, with the user and password in it, percent-encoded |
| `confirm` | `"primary"` | what `emit` waits for, see [Durability](#durability) |
| `deduplication` | `false` | stores an event emitted twice with one id only once, within the topic's window |
| `deduplicationConnections` | 16 | how many deduplicated emits run at once |
| `probe` | logs to the console | hears connection and server events |

Deduplication costs every emit, repeated or not. A deduplicated emit takes about three
times as long and runs alone on its connection. Each event id also takes 120 to 232
bytes of memory for the length of the window.

## Durability

A resolved `emit` survives a crash only as far as the server's settings make it.

| Setting | What a crash can lose |
| --- | --- |
| no persistence | everything, the record of your topics and subscriptions included |
| `appendonly yes`, `appendfsync everysec` | about the last second |
| `appendonly yes`, `appendfsync always` | nothing on that host |
| failover to a replica | whatever the replica had not received |

`confirm` makes an emit wait for more than the primary's reply.

- `"disk"` waits until the primary has synced its append-only file. `start()` refuses a
  server without one.
- `{ replicas: n }` waits until `n` replicas have received the event. While fewer are
  connected, every emit ends as unknown.

The emits that arrive during one wait share the next, and each wait ends after 5
seconds, so an emit waits 10 seconds at most, or until its deadline when that comes
first.

Flume needs a server that keeps its data. Nothing can report what a server lost when
it restarted empty.

## Memory

Redis holds every topic in memory, and every topic on a server shares it. Set
`maxmemory`, and leave `maxmemory-policy` at `noeviction`. A `volatile-*` policy also
works. Flume refuses to start on an `allkeys-*` policy, since it could evict a topic.

At 90% of `maxmemory` every `emit` is refused with reason `memory`, and handlers keep
running. Flume reads the memory once a second, so the last 10% must hold a second of
your peak traffic. Do not share the server with a cache that keeps it full.

`flume.status()` shows the memory in use and the unread count of each subscription that is
not broadcast, which names the one that fell behind. To free memory, let it catch up or
retire it, or lower the topic's age with `declare({ reconcile: true })`. Once memory
reaches `maxmemory` itself, Redis refuses those too, so raise it first.

A topic with `maxEntries` cannot fill the server alone. Its length is read once a
second, so a burst can pass the limit by a second of its rate. `maxBytes` does not exist
on Redis.

## Server

Flume runs against one primary at one address. `start()` refuses a server in cluster mode
and a Sentinel. For failover, put a proxy or a floating address in front. Before the
replica is promoted, it must cut its connections to the old primary and refuse new ones.
Flume then reconnects to the new one. An instance left connected to the old primary goes
on writing to it, and those events are lost.

Leave `stream-node-max-entries` between 1 and 10,000 and `stream-node-max-bytes` above 0.
`start()` refuses other values, since one trim could then hold up the whole server.

Each instance opens three connections and one more for every subscription. With
deduplication, `deduplicationConnections` replaces one of the three.

The server's clock decides ages and leases. A jump forward makes running events look
abandoned, so they run twice.

### Managed services

Flume has not run on a managed service yet. This is what their documentation says about
the commands it sends. Whether their failovers cut the connections to the old primary
first, as Flume needs, has not been checked, so ask before you rely on one.

- **ElastiCache** fits as a node-based cache with cluster mode disabled. A serverless
  cache does not, since it always runs in cluster mode.
- **Memorystore for Valkey** fits with cluster mode disabled. It refuses
  `CLIENT UNBLOCK`, so a subscription with nothing to read can take a second longer to
  stop, and logs `flume.read_failed` as it does.
- **Azure Managed Redis** fits with the non-clustered policy only, which Azure offers up
  to 25 GB.

The first two refuse `CONFIG GET` as well, so `start()` logs `node_size_unknown` once.

## Permissions

This user can do everything Flume does. Every key starts with `flume:`.

```sh
ACL SETUSER billing on >secret ~flume:* \
  +xadd +xreadgroup +xack +xclaim +xpending +xinfo +xgroup +xtrim +xdel +xlen +xrange \
  +get +set +del +unlink +exists +type +hget +hgetall +hset +hincrby +sadd +sismember \
  +smembers +incr +watch +unwatch +multi +exec +wait +waitaof +time +info +ping +hello \
  +client|setinfo +client|setname +client|id +client|unblock +config|get
```

`+config|get` lets `start()` check the stream node size. Without it the adapter warns
once and starts.

Redis can restrict keys but not consumer groups. Every service on a server can
therefore read and acknowledge another's events on the topics it can reach.

A topic lives in `flume:{<topic>}:stream`, and a subscription reads it through the group
`<namespace>:<subscription>`. Read them freely. Deleting or trimming one by hand loses
events that Flume cannot count.

An entry added to a topic by hand is parked as `invalid-envelope`. The `body` that
`flume.parked()` returns for it lists every field name and value as an array in Redis's
own protocol, or holds only the value when `envelope` was the one field.

## Reading a gap report

A gap counts events that left a topic before a subscription confirmed them.

| Cause | Meaning |
| --- | --- |
| `never-delivered` | they reached their age unread |
| `removed-while-pending` | they reached their age while being handled or retried |
| `unknown` | something else removed them, or a removal was interrupted, so the number is not known |

A count is `exact`, or `atMost` when the subscription was reading while the events were
removed.

## Server events

The default probe logs these to the console, each name after `flume.broker.`, as in
`flume.broker.disconnected`. To use your own logger, pass
`new LoggingBrokerProbe(logger)`.

| Level | Events |
| --- | --- |
| `error` | `disconnected` |
| `warn` | `dial_failed`, `memory_unbounded`, `memory_unknown`, `node_size_unknown`, `confirm_unreachable` |
| `info` | `connected`, `reconnected` |

## License

Apache-2.0. See [LICENSE](LICENSE).
