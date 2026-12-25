# @joaofnds/flume-tck

A broker contract test kit for [`@joaofnds/flume`](../flume). It holds the
behaviors every `Broker` adapter must show, so an adapter proves conformance by
running the shared cases instead of writing its own.

It is a source-only, test-time package. It ships TypeScript and no build, runs
under the adapter's Bun test runner, and production code never imports it.

## Usage

Call `brokerContractTests` from a test file with a `BrokerProfile` of the adapter.
[`src/profile.ts`](src/profile.ts) states what each member must do:

```ts
import { type BrokerProfile, brokerContractTests } from "@joaofnds/flume-tck";

export function redisContractTests(server: BrokerProfile["server"]): void {
  brokerContractTests({
    name: "Redis",
    deliveryTimeoutMs: 10_000,
    retryLatenessMs: 5_000,
    gapCountBound: "exact",
    capsTopicBytes: false,
    server,
  });
}
```

`server` resolves to a `BrokerServer`, which makes the adapter's brokers and acts on the
backend apart from flume. It deletes topics and positions the way an operator would,
refuses writes and acknowledgements the way a failing backend would, and reads what
the backend holds. A case that takes an adapter's word for what the backend did would
pass an adapter that is wrong about it. It also names the clock and the random source
the case runs on, which are the system's own for a real backend.

The cases run at the same time, because most of what they do is wait for a lease or
a sweep. The kit asks the profile for a server for each case and runs the case on a
topic no other case uses. A profile may back every one of them with one running
server, as long as what a case makes its server do, such as refusing a parking's
writes, reaches nothing another case uses. After the case the kit stops every
instance and consumer it started and then closes the server, whose `close` closes
every broker it made.

`deliveryTimeoutMs` is how long a delivery may take once the server can make it. The
kit adds a lease or a delay to it where a case waits for one to end. A case never
sleeps a fixed time. A wait that runs out rejects with flume-test-support's
`ConditionUnmetError` naming what did not happen. A case that shows something did
not happen, such as a second delivery, waits for a later event to arrive and then
asserts on what arrived before it.

`brokerContractTests` takes no list of cases, so an adapter cannot leave one out.
Where adapters may differ, the profile states the difference. `retryLatenessMs` is
how long after its delay a retry may start, and `gapCountBound` is whether a sweep's
gap counts are exact or bounds the removals did not exceed. `capsTopicBytes` is
whether the broker caps a topic's bytes. One that cannot runs a case in which it
refuses a declaration with `maxBytes`, in place of the two about the cap.

## What it covers

The files in [`src/cases`](src/cases) hold one case for each promise of the ports, and
the case names read as the list of them. Behavior of one server alone, such as Redis
pending entries or JetStream acknowledgement floors, is tested in the adapter's own
package.

## Testing the kit

Run `bun run nx test @joaofnds/flume-tck` from the repository root. The kit's
own test runs every case on `FakeBroker`, where each must pass, and runs each case
against a broker decorator built to break that one behavior, where it must fail at
the check the test names. Each file in `test/group-mutants` is keyed on the names of
one group of cases, so a case added without a mutant does not compile.

## License

Apache-2.0. See [LICENSE](../../LICENSE).
