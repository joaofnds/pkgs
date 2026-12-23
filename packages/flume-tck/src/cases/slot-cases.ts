import { EventHandler } from "@joaofnds/flume";
import { DEFAULT_SLOTS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { Collector } from "../collector";
import { ContractFixture } from "../contract-fixture";
import { Gate } from "../gate";

const FLEET_SIZE = 17;
const QUEUED_EVENTS = 100;

type Holder = "two slots" | "default slots" | "one slot";

function holding(
	holder: Holder,
	runs: Collector<Holder>,
	released: Gate,
): EventHandler {
	return {
		async handle() {
			runs.add(holder);
			await released.passed;
		},
	};
}

interface SlotHolder {
	readonly holder: Holder;
	readonly slots?: number;
	readonly runs: Collector<Holder>;
	readonly released: Gate;
}

async function started(
	fixture: ContractFixture,
	{ holder, slots, runs, released }: SlotHolder,
) {
	const app = fixture.instance();

	app.topic(fixture.topic);
	app.on(fixture.topic, "charge", holding(holder, runs, released), { slots });
	await app.start();

	return app;
}

export const slotCases = {
	"runs no more handlers at once on an instance than its slots, four by default":
		async (fixture: ContractFixture) => {
			const runs = fixture.collector<Holder>();
			const released = fixture.gate();
			const twoSlots = await started(fixture, {
				holder: "two slots",
				slots: 2,
				runs,
				released,
			});

			for (let event = 1; event <= 7; event++)
				await twoSlots.emit(fixture.topic, event);
			await fixture.until(
				"the instance with two slots runs two events",
				() => runs.items.length >= 2,
			);
			await started(fixture, { holder: "default slots", runs, released });
			await fixture.until(
				"the instance with default slots runs four more",
				() => runs.items.length >= 6,
			);
			await started(fixture, { holder: "one slot", slots: 1, runs, released });
			await fixture.until(
				"the instance with one slot runs the last",
				() => runs.items.length >= 7,
			);

			assertClaim({
				claim:
					"each instance runs as many events as its slots, and reads none it cannot run",
				actual: {
					"two slots": runs.items.filter((run) => run === "two slots").length,
					"default slots": runs.items.filter((run) => run === "default slots")
						.length,
					"one slot": runs.items.filter((run) => run === "one slot").length,
				},
				expected: { "two slots": 2, "default slots": 4, "one slot": 1 },
			});
		},

	"runs the slots of every instance at once, with no ceiling across the fleet":
		async (fixture: ContractFixture) => {
			const runs = fixture.collector<number>();
			const released = fixture.gate();
			const fleet = [];
			for (let instance = 0; instance < FLEET_SIZE; instance++) {
				const app = fixture.instance();

				app.topic(fixture.topic);
				app.on(fixture.topic, "charge", {
					async handle() {
						runs.add(instance);
						await released.passed;
					},
				});
				await app.start();
				fleet.push(app);
			}

			for (let event = 1; event <= QUEUED_EVENTS; event++)
				await fleet[event % FLEET_SIZE]?.emit(fixture.topic, event);
			await fixture.until(
				"every instance runs as many events as its slots",
				() => runs.items.length >= FLEET_SIZE * DEFAULT_SLOTS,
			);

			assertClaim({
				claim: "each of the 17 instances runs its four slots at once",
				actual: Array.from(
					{ length: FLEET_SIZE },
					(_, instance) => runs.items.filter((run) => run === instance).length,
				),
				expected: Array.from({ length: FLEET_SIZE }, () => DEFAULT_SLOTS),
			});
		},
};
