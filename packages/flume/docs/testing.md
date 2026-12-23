# Testing, and replacing a part

`@joaofnds/flume/testing` runs a whole instance in memory, with no server and no real
time. The same seams take your own codec, probe, clock and random source in production.

## A test with fakes

```ts
import assert from "node:assert/strict";
import {
  FakeClock,
  FakeProbe,
  FakeRandom,
  FakeServer,
  RecordingHandler,
} from "@joaofnds/flume/testing";

const server = new FakeServer();
const handler = new RecordingHandler();
const testing = new Flume({
  namespace: "test",
  broker: server.connect,
  clock: new FakeClock(),
  random: new FakeRandom(),
  probe: new FakeProbe(),
});

testing.topic("order.placed");
testing.on({ topic: "order.placed", subscription: "charge-card" }, handler);
await testing.start();

await testing.emit("order.placed", { cents: 4200 });
await server.broker(testing.instanceId).idle();

assert.deepEqual(handler.payloads(), [{ cents: 4200 }]);
```

`FakeClock` moves only when a test calls `advance`, so a retry or a deadline is a call
away.

Instances that share a `FakeServer` share one `FakeRandom` too, because it hands out
their ids. `handler.fail()` makes a handler throw until `handler.succeed()`. Each of
these fakes has a `reset()`, which makes it as new for the next test.

## Replacing a part

Each part is an interface you can implement and pass to `new Flume()`.

- `Codec` turns a payload into bytes and back. The default is JSON.
- `Probe` hears every event in the
  [table of what to watch](operating.md#what-to-watch). To keep the default events and
  send them to your own logger, pass `new LoggingProbe(logger)` with a `ProbeLogger`.
- `Clock` and `Random` give time, timers, jitter and ids.

An error thrown by a probe never reaches your events.
