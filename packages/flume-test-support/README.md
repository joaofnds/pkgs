# @joaofnds/flume-test-support

Fault support for the flume suites:

- `FaultProxy`, a TCP proxy in front of a suite's shared test server. It acts on
  its own connections only, so brokers connected straight to the server are
  untouched.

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
