# @joaofnds/flume-test-support

Fault support for the flume suites:

- `FaultProxy`, a TCP proxy in front of a suite's shared test server. It acts on
  its own connections only, so brokers connected straight to the server are
  untouched.
- `DeliveryLedger`, which checks that every event whose emit resolved was handled
  to completion, or dead-lettered, by each subscription.
- `LossyNetwork`, a broker family that loses events on purpose, so a check can
  show that it notices a loss.

It is a private, source-only, test-time package. It ships TypeScript and is never
built, and production code never imports it. A consuming package adds it as a
workspace dev dependency and lists it in its vitest config's
`server.deps.inline`, next to `@joaofnds/flume-tck`.

It is kept apart from `@joaofnds/flume/testing` because that entry point is
published from a dependency-free, runtime-neutral core, while the proxy needs
`node:net`.

## FaultProxy

```ts
const proxy = await FaultProxy.start("redis://localhost:6381");
const broker = new RedisStreamsBroker({ redis: { url: proxy.url } });

proxy.stallOn("XREADGROUP"); // stop forwarding once a client sends this
proxy.resume();              // flush what was held and forward again
proxy.sever();               // close every live connection
proxy.refuseNew();           // keep the port, close each new connection
proxy.acceptNew();
proxy.close();
```

`url` carries only the upstream's scheme, with the proxy's own host and port. It
drops credentials, a path such as a Redis database index, and a query, so pass
those to the client separately.

Every fault acts on all of the proxy's connections at once. Once any client sends
the stall pattern, matched in any case, traffic stops both ways on every
connection, including ones dialled later, until `resume()`. `sever()` closes them
all and leaves a stall armed. Route only the clients a test means to fault
through the proxy.

`refuseNew()` followed by `sever()` is how a suite makes a client spend its
reconnect budget. Refuse first, so a redial cannot be forwarded if the test
awaits anything between the two calls. The proxy keeps its listener open while
refusing, so the client's redials are closed by the proxy rather than refused by
whatever process binds the freed port next.

## DeliveryLedger

```ts
const ledger = new DeliveryLedger();
const app = ledger.instance({ namespace: "ns", broker, codec, clock });
app.subscribe("orders", "charge", { handler: chargeHandler });
await app.flume.start();

await app.emit("orders", "order-1");

await ledger.verify({ within: 5000 }); // throws LostEventsError naming each lost key
```

Each `instance()` builds one Flume, the way one process runs one. The ledger
names a subscription as Flume does, by topic and namespaced name. Instances of a
competing subscription share it, so their keys merge. Each instance of a
broadcast subscription is checked on its own, and a dead letter counts for the
instance that dead-lettered it.

The ledger owns the Flume's probe, which it uses to count dead letters, so a
suite cannot attach a probe of its own to a ledger instance.

The ledger's key is the whole payload, `{ ledgerKey }`, because `emit` returns no
id. A key counts as handled only once the handler resolves, because a handler
that hung or threw did not process the event. A subscription is expected to
handle every key emitted to its topic after it subscribed. Start the instance
before emitting, since a broker that starts a group from new messages does not
deliver what was emitted before `start()`, and the ledger would report it lost.
Emitting to a topic no ledger subscription watches throws `UnwatchedTopicError`,
since nothing would check it, and emitting a key twice to one topic throws
`ReusedKeyError`, since a second loss under that key would go unseen.

## LossyNetwork

`network.broker(instanceId)` returns a `Broker`. Brokers from one network share
its streams and groups. A delivery abandoned by a stopped consumer is never
handed to another consumer, a message whose `deliver()` rejects is dropped, and
`ack()` does nothing. `nack()` does redeliver, straight away, to the group's first
live consumer. Two networks share nothing, so tests cannot leak messages
into each other.
