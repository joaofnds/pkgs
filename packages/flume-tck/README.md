# @joaofnds/flume-tck

A broker contract test kit for [`@joaofnds/flume`](../flume). It holds the
behaviors every `Broker` adapter must show, so an adapter proves conformance by
running the shared cases instead of writing its own.

It is a source-only, test-time package. It ships TypeScript and no build, runs
under the adapter's Bun test runner, and production code never imports it.

## Usage

Call `brokerContractTests` from a test file with a profile of the adapter:

```ts
import { brokerContractTests } from "@joaofnds/flume-tck";

brokerContractTests({
	name: "Redis",
	deliveryTimeoutMs: 20_000,
	server: () => {
		const brokers: RedisBroker[] = [];
		return {
			broker: (instance) => {
				const broker = new RedisBroker(url, instance);
				brokers.push(broker);
				return broker;
			},
			refusingAcknowledgements: async () => {
				const user = await createUserDeniedAcknowledgements();
				return (instance) => new RedisBroker(urlFor(user), instance);
			},
			createDriftedTopic: async (topic) => createTopicElsewhere(topic),
			deleteTopic: async (topic) => deleteStream(topic),
			deletePosition: async (subscription) => destroyGroup(subscription),
			deleteParking: async (subscription) => deleteParkingStream(subscription),
			refuseParkingWrites: async (subscription) => refuseWrites(subscription),
			close: async () => {
				await Promise.all(brokers.map((broker) => broker.close()));
			},
		};
	},
});
```

The server also acts on the backend the way an operator outside flume would.
`createDriftedTopic` creates a topic with every broker-enforced setting the
backend lets differ from flume's declaration and returns those settings.
`deleteTopic` deletes a topic's stream, `deletePosition` deletes a competing
subscription's position, and `deleteParking` deletes the stream that holds a
competing subscription's parked messages. `refuseParkingWrites` makes the backend refuse writes to
a subscription's parking stream while the stream stays, as a full server would,
and returns a function that lets them through again. The kit lets them through
when the case ends. `refusingAcknowledgements` returns brokers through which the
backend refuses every acknowledgement, which is how a case builds an instance
that dies after its park is stored and before the original is acknowledged.

The kit asks the profile for a server for each case and runs the case on a topic
no other case uses. Every Flume instance the case builds gets its own broker from
that server, since a broker serves the one instance it was built for. The kit
also builds one broker of its own, for an instance id it draws, to publish and
consume without a Flume. After the
case the kit stops every instance and consumer it started and then closes the
server, which closes every broker it made.

`deliveryTimeoutMs` bounds every wait for something the case expects, including
a redelivery, so it must exceed the adapter's lease. A case never sleeps a fixed
time. A wait that runs out rejects with flume-test-support's
`ConditionUnmetError` naming what did not happen. A case that shows something did
not happen, such as a second delivery, waits for a later event to arrive and then
asserts on what arrived before it.

Every adapter runs every case, and `brokerContractTests` takes no list of cases.
Where adapters may differ, the profile states the difference and the case asserts
through it. `retryLatenessMs` is how long after its delay a retry may start,
`gapCountBound` is whether a sweep's gap counts are exact or bounds the removals
did not exceed, and `capsTopicBytes` is whether the broker caps a topic's bytes. A
broker that cannot cap them must refuse a declaration with `maxBytes`.

## What it covers

Delivery: a fresh delivery has count 1, a body that is not UTF-8 arrives byte for
byte, a stopped consumer receives nothing more, what is published while a
subscription has no consumer waits for the next one, and an event is handled
exactly once.

Redelivery: a nacked event comes back with count 2, a message whose delivery
callback rejected is redelivered, and a failing handler leaves an independent
subscription on the same topic untouched.

Stopping: a handler that finishes while its instance stops is acknowledged and runs
nowhere again, a competing delivery whose handler still runs at the stop cutoff goes
to a surviving instance as its next attempt, a handler that finishes after its
instance stopped settles nothing and is reported while its event runs again, and a
broadcast delivery still running at the cutoff is dropped and reported as stopped.

Declaration: a first declaration writes each record entry with its owner and the
server time, a start adopts a topic and position that have no entries, a topic
created elsewhere is reported as drift, a later declaration that differs from the
record is reported as drift without overwriting it, a subscription on an
undeclared topic waits in `starting` until the owner declares it, and an emit to
an undeclared topic is rejected as `not-declared` until then.

Reconcile: a reconcile writes an owned topic's declared settings into its entry
and keeps the entry's owner and first-declared time, writes a subscription's
declared maximum attempts into its entry the same way, shows in a running
instance's drift within one re-read period, refuses a strategy change
with a `TopologyMismatchError` naming the strategy and a delivery change with one
naming the delivery and leaves the entry as it was,
leaves a topic another namespace owns as it is and reports each setting it holds
differently as drift, and of several writers that read the same entry exactly
one replaces it. A recreate creates a lost position again, empty, and keeps a
present one with what it holds.

Topology loss: deleting a running subscription's position ends it as `lost` while
its sibling keeps handling events, deleting a topic's stream ends every running
subscription of the topic as `lost`, an emit to that topic is rejected as `lost`,
a position deleted while its subscription was stopped ends it as `lost` on the
next start, and a subscription new to a topic whose stream was deleted ends as
`lost` at its first start.

Routing and lifetimes: competing consumers of one subscription split its work,
each independent subscription receives every event, and a delivery settled in one of
several successive consumer lifetimes on one broker never returns, even once its
lease would have ended.

Adapter-specific behavior, such as Redis pending entries or JetStream
acknowledgement floors, is tested in the adapter's own package.

## Testing the kit

Run `bun run nx test @joaofnds/flume-tck` from the repository root. The kit's
own test runs every case on `FakeBroker`, where each must pass, and runs each case
against a broker decorator built to break that one behavior, where it must fail at
the check the test names. The mutant table is keyed on the case names, so a case
added without a mutant does not compile.

## License

Apache-2.0. See [LICENSE](../../LICENSE).
