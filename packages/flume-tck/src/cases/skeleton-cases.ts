import { Flume, PublishRefusedError, Retention } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";

const HOUR_MS = 60 * 60 * 1000;

function declare(
	app: Flume,
	fixture: ContractFixture,
	handler?: CollectingHandler,
): void {
	app.topic(fixture.topic, {
		retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
	});
	if (handler) app.on(fixture.topic, "charge", handler, { slots: 1 });
}

export const skeletonCases = {
	"carries an event from emit to a competing handler, and one emitted while the subscription is stopped to its next start":
		async (fixture: ContractFixture) => {
			const first = fixture.instance();
			const firstHandler = fixture.handler();
			declare(first, fixture, firstHandler);
			await first.start();
			await first.emit(fixture.topic, "while running", { id: "skeleton-1" });
			await fixture.until(
				"the running subscription handles the event",
				() => firstHandler.events.items.length === 1,
			);
			await first.stop();
			const producer = fixture.instance();
			declare(producer, fixture);
			await producer.start();
			await producer.emit(fixture.topic, "while stopped", {
				id: "skeleton-2",
			});
			const second = fixture.instance();
			const secondHandler = fixture.handler();
			declare(second, fixture, secondHandler);

			await second.start();
			await fixture.until(
				"the next start handles the event emitted while stopped",
				() => secondHandler.events.items.length > 0,
			);

			assertClaim({
				claim: "each start handles only the events it was owed, by id",
				actual: [
					firstHandler.events.items.map((event) => event.id),
					secondHandler.events.items.map((event) => event.id),
				],
				expected: [["skeleton-1"], ["skeleton-2"]],
			});
		},
	"refuses an emit before start and after stop as disconnected": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		declare(app, fixture);
		const refusal = (error: unknown) =>
			error instanceof PublishRefusedError ? error.cause : error;
		const before = await app
			.emit(fixture.topic, "before start")
			.then(() => "stored", refusal);
		await app.start();
		await app.stop();

		const after = await app
			.emit(fixture.topic, "after stop")
			.then(() => "stored", refusal);

		assertClaim({
			claim: "an emit outside a run is refused as disconnected",
			actual: [before, after],
			expected: ["disconnected", "disconnected"],
		});
	},
};
