import { EventHandler } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { Collector } from "../collector";
import { ContractFixture } from "../contract-fixture";
import { Gate } from "../gate";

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

async function started(
	fixture: ContractFixture,
	holder: Holder,
	slots: number | undefined,
	runs: Collector<Holder>,
	released: Gate,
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
			const twoSlots = await started(fixture, "two slots", 2, runs, released);

			for (let event = 1; event <= 7; event++)
				await twoSlots.emit(fixture.topic, event);
			await fixture.until(
				"the instance with two slots runs two events",
				() => runs.items.length >= 2,
			);
			await started(fixture, "default slots", undefined, runs, released);
			await fixture.until(
				"the instance with default slots runs four more",
				() => runs.items.length >= 6,
			);
			await started(fixture, "one slot", 1, runs, released);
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
};
