# @joaofnds/flume-tck

A broker **contract test kit** for [`@joaofnds/flume`](../flume): one suite of
port-level behaviors that every `Broker` adapter must satisfy, so a new adapter
proves its conformance by running the shared suite instead of re-writing the tests.

It is a **source-only, test-time** package — it ships TypeScript, never a build, and
is consumed under the adapter's Bun test runner. Production code
never imports it.

## Usage

Call `brokerContractTests` with the adapter’s capabilities and a factory that opens a connected runtime broker. Each test supplies a fresh generation manifest to `makeBroker`. The Redis and JetStream conformance tests are complete factory examples. [Redis](../flume-redis/test/conformance.test.ts) · [JetStream](../flume-nats/test/conformance.test.ts)

For an explicitly provisioned adapter, supply three fixture operations with separate admin credentials.

- `provisionTopology(manifest)` creates live and parking routes before clients publish.
- `provisionSubscription(manifest, member)` establishes the durable's initial position. The suite can publish before this call, and again after it while the subscriber is offline. Connecting the runtime must preserve that position.
- `readParking(manifest, topic)` returns the stored parking frames. This observation reads retained data without acknowledging it or enrolling another subscription.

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
redelivery window to catch a missing ack. The NATS fixture waits 18.5 seconds with an 18-second acknowledgement lease.
The Redis fixture allows 18 seconds for its 16-second idle threshold and reclaim sweep. `deliveryTimeoutMs` bounds
the wait for an expected delivery and defaults to **5,000 ms**.

## What it covers

The suite drives the broker and Flume facade and records the events each handler receives. Parking checks read the original stored frames. Adapter-specific checks for Redis pending entries, reclaim cursors and JetStream acknowledgement floors live in the adapter packages.

The base suite covers fresh delivery with `deliveryCount` 1, non-UTF-8 round-trip,
exactly-once processing, `startFrom:"new"`, exact deliveries across competing
consumers and independent subscriptions, and no further delivery after `stop()`.

Capability-gated behaviors (a broker declares what it supports; the rest are skipped):

| Capability | Behaviors |
| --- | --- |
| `redelivery` | Stable IDs and incremented counts after nack, callback rejection, or stop with unsettled work. Dead-letter boundaries at one and two attempts. Sibling-handler isolation. |
| `startFromBeginning` | replays events published before the subscription |
| `broadcast` | Each instance receives exactly one copy of every event. |
| `redrive` | Implement `redrive(manifest, parking)` with a restricted operator transport. The helper `redriveParkingPage(transport, parking)` scans one bounded page and waits for durable replay confirmation. The suite checks empty parking and verifies that only the intended subscriber reprocesses a replay. |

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
