import { ConsumerState, TopologyLostError } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { RecordEntry } from "../record-entry";

function ending(state: ConsumerState): unknown {
	if (state.status !== "terminal") return state.status;
	if (state.reason !== "lost") return { reason: state.reason };

	return {
		reason: state.reason,
		cause:
			state.cause instanceof TopologyLostError
				? "TopologyLostError"
				: state.cause,
	};
}

function stateOf(entry: RecordEntry | undefined): unknown {
	return entry?.kind === "present" ? entry.state : entry;
}

async function declaredCharge(fixture: ContractFixture): Promise<void> {
	const earlier = fixture.instance();
	earlier.topic(fixture.topic);
	earlier.on(fixture.topic, "charge", fixture.handler());
	await earlier.declare();
}

export const retireCases = {
	"retires a subscription by writing its entry as a tombstone and deleting its position":
		async (fixture: ContractFixture) => {
			await declaredCharge(fixture);
			const [, first] = await fixture.entries("charge");
			const retiring = fixture.instance();

			await retiring.retire([{ topic: fixture.topic, subscription: "charge" }]);

			const [, retired] = await fixture.entries("charge");
			assertClaim({
				claim:
					"the entry keeps its settings, owner and first-declared time as a tombstone, and the position is gone",
				actual: {
					entry: retired,
					position: await fixture.positionPresent("charge"),
				},
				expected: {
					entry: { ...first, state: "retired" },
					position: false,
				},
			});
		},

	"deletes the position of a subscription a crashed retire left tombstoned on a rerun":
		async (fixture: ContractFixture) => {
			await declaredCharge(fixture);
			await fixture.tombstone("charge");
			const rerun = fixture.instance();

			await rerun.retire([{ topic: fixture.topic, subscription: "charge" }]);

			assertClaim({
				claim:
					"the rerun deletes the position the crashed retire left, and the entry stays a tombstone",
				actual: {
					state: stateOf((await fixture.entries("charge"))[1]),
					position: await fixture.positionPresent("charge"),
				},
				expected: {
					state: "retired",
					position: false,
				},
			});
		},

	"ends a retired subscription as retired on an instance that starts after the retire":
		async (fixture: ContractFixture) => {
			await declaredCharge(fixture);
			const retiring = fixture.instance();
			await retiring.retire([{ topic: fixture.topic, subscription: "charge" }]);
			const previous = fixture.instance();
			previous.topic(fixture.topic);
			const charge = previous.on(fixture.topic, "charge", fixture.handler());

			await previous.start();

			assertClaim({
				claim:
					"the instance that still registers the subscription ends it as retired at start",
				actual: ending(charge.state),
				expected: { reason: "retired" },
			});
		},

	"ends a subscription running on another instance as retired when it is retired":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.topic(fixture.topic);
			const charge = app.on(fixture.topic, "charge", fixture.handler());
			await app.start();
			const retiring = fixture.instance();

			await retiring.retire([{ topic: fixture.topic, subscription: "charge" }]);
			await fixture.poll(
				"the running subscription ends once it is retired",
				() => charge.state.status === "terminal",
			);

			assertClaim({
				claim: "the running subscription ends as retired",
				actual: ending(charge.state),
				expected: { reason: "retired" },
			});
		},
};
