import { Retention } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { outcomeOf } from "../readings/outcome-of";
import { startedCharge } from "../setups/started-charge";
import { startedOwner } from "../setups/started-owner";

const RETENTION = Retention.untilAcknowledged({ maxAgeMs: 60 * 60 * 1000 });

export const skeletonCases = {
	"carries an emitted event to a competing handler": async (
		fixture: ContractFixture,
	) => {
		const { app, handler } = await startedCharge(fixture, RETENTION);

		await app.emit(fixture.topic, "while running", { id: "skeleton-1" });
		await fixture.until(
			"the running subscription handles the event",
			() => handler.events.items.length > 0,
		);
		await app.stop();

		assertClaim({
			claim: "the handler receives the emitted event, by id",
			actual: handler.ids,
			expected: ["skeleton-1"],
		});
	},

	"carries an event emitted while its subscription is stopped to the next start":
		async (fixture: ContractFixture) => {
			const earlier = await startedCharge(fixture, RETENTION);
			await earlier.app.stop();
			const producer = await startedOwner(fixture, { retention: RETENTION });
			await producer.emit(fixture.topic, "while stopped", {
				id: "skeleton-2",
			});
			await producer.stop();

			const { handler } = await startedCharge(fixture, RETENTION);
			await fixture.until(
				"the next start handles the event emitted while stopped",
				() => handler.events.items.length > 0,
			);

			assertClaim({
				claim: "the next start handles the event emitted while stopped, by id",
				actual: handler.ids,
				expected: ["skeleton-2"],
			});
		},

	"refuses an emit before start and after stop as disconnected": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		app.topic(fixture.topic, { retention: RETENTION });
		const before = await outcomeOf(app.emit(fixture.topic, "before start"));
		await app.start();
		await app.stop();

		const after = await outcomeOf(app.emit(fixture.topic, "after stop"));

		assertClaim({
			claim: "an emit outside a run is refused as disconnected",
			actual: [before, after],
			expected: ["disconnected", "disconnected"],
		});
	},
};
