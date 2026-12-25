# Testing, and replacing a part

`@joaofnds/flume/testing` runs a whole instance in memory, with no server and no real
time. The same seams take your own codec, probe, clock and random source in production.

## A test with fakes

```ts
import assert from "node:assert/strict";
import { Flume } from "@joaofnds/flume";
import {
  FakeClock,
  FakeProbe,
  FakeRandom,
  FakeServer,
  RecordingHandler,
} from "@joaofnds/flume/testing";

const server = new FakeServer();
const handler = new RecordingHandler();
const clock = new FakeClock();
const testing = new Flume({
  namespace: "test",
  broker: server.connect,
  clock,
  random: new FakeRandom(),
  probe: new FakeProbe(),
});

testing.topic("order.placed");
testing.on({ topic: "order.placed", subscription: "charge-card" }, handler);
await testing.start();

await testing.emit("order.placed", { cents: 4200 });
await server.broker(testing.instanceId).idle();

assert.deepEqual(handler.payloads, [{ cents: 4200 }]);
```

For a service that only publishes, read what the server stored. Each message has its
`topic`, `id` and `payload`.

```ts
assert.deepEqual(
  server.publishedTo("order.placed").map((message) => message.payload),
  [{ cents: 4200 }],
);
```

`FakeServer` reads payloads as JSON. With your own codec, pass it to both, as in
`new FakeServer({ codec })`.

`FakeClock` moves only when a test calls `advance`, so a retry or a deadline is a call
away. The first retry comes within a second, the next within 2, then 4.

```ts
const recover = handler.fail();
await testing.emit("order.placed", { cents: 100 });
await server.broker(testing.instanceId).idle();

recover();
clock.advance(1_000);
await server.broker(testing.instanceId).idle();

assert.deepEqual(handler.payloads.slice(1), [{ cents: 100 }, { cents: 100 }]);
```

`FakeProbe` keeps what the library reports in one list for each method of `Probe`, named
after it, such as `parkedCalls` for `parked`.

`server.broker(testing.instanceId)` also makes the broker misbehave. Every method that
makes calls fail or wait, such as `refusePublishes("full")`, `dropConnection()` or
`holdTopologyCalls()`, returns the function that undoes it.

```ts
const accept = server.broker(testing.instanceId).refusePublishes("full");
await assert.rejects(testing.emit("order.placed", { cents: 4200 }));

accept();
await testing.emit("order.placed", { cents: 4200 });
```

`handler.fail(new PermanentFailure("card declined"))` chooses the error a
`RecordingHandler` throws.

Instances that share a `FakeServer` share one `FakeRandom` too, because it hands out
their ids. Each of these fakes has a `reset()`, which makes it as new for the next test.

## Replacing a part

Each part is an interface you can implement and pass to `new Flume()`.

- `Codec` turns a payload into bytes and back. The default is JSON.
- `Probe` hears everything in the
  [table of what to watch](operating.md#what-to-watch), and each publish and each handled
  event with its timing. To send the default lines to your own logger, pass
  `new LoggingProbe(logger)` with a `ProbeLogger`.
- `Clock` and `Random` give time, timers, jitter and ids.

Extend `LoggingProbe` to keep its lines and add metrics. A probe method can be `async`.
Flume does not wait for it, and an error it throws or rejects with never reaches your
events.

```ts
import {
  ConsoleProbeLogger,
  LoggingProbe,
  SystemClock,
  type DeliveryObservation,
  type ProcessingTiming,
  type SubscriptionObservation,
} from "@joaofnds/flume";

class SlowestHandler extends LoggingProbe {
  slowestMs = 0;

  override handled(
    _subscription: SubscriptionObservation,
    _delivery: DeliveryObservation,
    timing: ProcessingTiming,
  ): void {
    this.slowestMs = Math.max(this.slowestMs, timing.handlerDurationMs);
  }
}

const probe = new SlowestHandler(
  new ConsoleProbeLogger(console, new SystemClock()),
);
```

`failed` gives the time of a run that failed as `handlerDurationMs` on its error, and
leaves it out for an event the handler never saw.
