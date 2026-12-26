import { DEFAULT_SLOTS } from "@joaofnds/flume/adapter/testing";

import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { emitNumbered } from "../setups/emit-numbered";
import { SlotFleet } from "../setups/slot-fleet";

const FLEET = Array.from({ length: 17 }, (_, index) => `instance ${index + 1}`);
const QUEUED_EVENTS = 100;

export const slotCases = {
	"runs no more handlers at once on an instance than its slots, four by default":
		async (fixture: ContractFixture) => {
			const fleet = new SlotFleet(fixture);
			const twoSlots = await fleet.start("two slots", 2);

			await emitNumbered(twoSlots, fixture.topic, 7);
			await fixture.until(
				"the instance with two slots runs two events",
				() => fleet.running >= 2,
			);
			await fleet.start("default slots");
			await fixture.until(
				"the instance with default slots runs four more",
				() => fleet.running >= 6,
			);
			await fleet.start("one slot", 1);
			await fixture.until(
				"the instance with one slot runs the last",
				() => fleet.running >= 7,
			);

			assertClaim({
				claim:
					"each instance runs as many events as its slots, and reads none it cannot run",
				actual: {
					"two slots": fleet.runningOn("two slots"),
					"default slots": fleet.runningOn("default slots"),
					"one slot": fleet.runningOn("one slot"),
				},
				expected: { "two slots": 2, "default slots": 4, "one slot": 1 },
			});
		},

	"runs the slots of every instance at once, with no ceiling across the fleet":
		async (fixture: ContractFixture) => {
			const fleet = new SlotFleet(fixture);
			const [first] = await fleet.startEach(FLEET);

			await emitNumbered(first, fixture.topic, QUEUED_EVENTS);
			await fixture.until(
				"every instance runs as many events as its slots",
				() => fleet.running >= FLEET.length * DEFAULT_SLOTS,
			);

			assertClaim({
				claim: "each of the 17 instances runs its four slots at once",
				actual: FLEET.map((name) => fleet.runningOn(name)),
				expected: FLEET.map(() => DEFAULT_SLOTS),
			});
		},
};
