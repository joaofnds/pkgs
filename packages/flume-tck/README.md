# @joaofnds/flume-tck

A broker **contract test kit** for [`@joaofnds/flume`](../flume): one suite of
port-level behaviors that every `Broker` adapter must satisfy, so a new adapter
proves its conformance by running the shared suite instead of re-writing the tests.

It is a **source-only, test-time** package — it ships TypeScript, never a build, and
is consumed under the adapter's Bun test runner. Production code
never imports it.

## Usage

In an adapter package, add it as a dev dependency and call `brokerContractTests` from
a test file with a factory that produces a connected broker against your real backend:

```ts
// packages/flume-redis/test/conformance.test.ts
import { brokerContractTests } from "@joaofnds/flume-tck";
import { RedisStreamsBroker } from "../src/index";
import { BrokerHarness } from "./support/harness";

brokerContractTests<RedisStreamsBroker>("RedisStreamsBroker", {
  capabilities: {
    redelivery: true,
    startFromBeginning: true,
    broadcast: true,
    redrive: true,
  },
  async makeBroker(options) {
    const broker = new RedisStreamsBroker({
      redis: { url: "redis://localhost:6381" },
      consumerName: options?.consumerName,
      instanceId: options?.instanceId,
      readTimeout: 100,
      readCount: 1,
      reclaim: { interval: 50, minIdleTime: 750, throughputThreshold: 1_000_000 },
      broadcast: { heartbeatInterval: 25, heartbeatTtl: 100 },
      reaper: { interval: 1000, trim: false },
    });
    await broker.connect();
    return broker;
  },
  closeBroker: (broker) => broker.close(),
  async provision(topic) {
    await using admin = await BrokerHarness.start();
    await admin.provision(topic);
  },
  quietWindowMs: 1000,
  redrive: (broker, args) => broker.redriveDeadLetters(args),
});
```

The Redis fixture provisions the stream through a separate admin connection.
This lets the suite publish before enrolling a consumer. Redis rejects a
publication to a missing stream.

Bun loads the kit's TypeScript source directly. Run the adapter's Nx test target
to build dependencies and manage its test server.

### Contenders and observation windows

The competing case holds the first consumer's callback and requires the second
consumer to handle a known later event before releasing it. Configure the adapter
fixture for one active callback and at most two prefetched events per consumer.
The reclaim or ack deadline leaves room for the second consumer to start and
handle the event while the first callback is held.

The suite waits `quietWindowMs` before closing observations that require no
further deliveries. It defaults to **250 ms** and must exceed the adapter's
redelivery window to catch a missing ack. The NATS fixture uses a 2,000 ms ack
deadline and a 3,000 ms observation window. The Redis fixture uses a 750 ms
minimum idle time and a 1,000 ms observation window. `deliveryTimeoutMs` bounds
the wait for an expected delivery and defaults to **5,000 ms**.

## What it covers

The suite asserts **observable port behavior** — never broker internals. It drives the
`Broker` port (`publish` / `consume`) and the `Flume` facade, observes via the handler's
recorded events and by consuming the dead-letter topic, and uses no backend
introspection. Adapter-internal mechanics (Redis PEL, reclaim cursors, NATS ack_wait)
stay in the adapter's own tests.

The base suite covers fresh delivery with `deliveryCount` 1, non-UTF-8 round-trip,
exactly-once processing, `startFrom:"new"`, exact deliveries across competing
consumers and independent subscriptions, and no further delivery after `stop()`.

Capability-gated behaviors (a broker declares what it supports; the rest are skipped):

| Capability | Behaviors |
| --- | --- |
| `redelivery` | Stable IDs and incremented counts after nack, callback rejection, or stop with unsettled work. Dead-letter boundaries at one and two attempts. Sibling-handler isolation. |
| `startFromBeginning` | replays events published before the subscription |
| `broadcast` | Each instance receives exactly one copy of every event. |
| `redrive` | Requires a `redrive()` hook. The hook reports zero on an empty stream. When redelivery is also enabled, the handler reprocesses the replayed dead letter. |

## Testing the kit

Run `bun run nx test @joaofnds/flume-tck --skip-nx-cache` from the repository
root. The in-process fixture has a healthy control and exercises the same suite
against lost unsettled work, all work going to the first contender, a delayed
duplicate, and delivery after stop. Each mutant must fail at its expected check.

To replay one case, select its fixture and contract test name.

```sh
FLUME_TCK_MUTATION=later-duplicate bun test --timeout=1500 \
  ./packages/flume-tck/test/fixtures/contract.ts \
  -t 'splits work across competing consumers in the same group'
```

## License

Apache-2.0. See [LICENSE](../../LICENSE).
