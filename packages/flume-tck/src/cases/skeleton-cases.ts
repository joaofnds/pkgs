import { Flume, PublishRefusedError, Retention } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";

const HOUR_MS = 60 * 60 * 1000;

function declareTopic(app: Flume, fixture: ContractFixture): void {
	app.topic(fixture.topic, {
		retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
	});
}

function subscribe(
	app: Flume,
	fixture: ContractFixture,
	handler: CollectingHandler,
): void {
	declareTopic(app, fixture);
	app.on(fixture.topic, "charge", handler, { slots: 1 });
}

export const skeletonCases = {
	"carries an emitted event to a competing handler": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		const handler = fixture.handler();
		subscribe(app, fixture, handler);
		await app.start();

		await app.emit(fixture.topic, "while running", { id: "skeleton-1" });

		await fixture.until(
			"the running subscription handles the event",
			() => handler.events.items.length > 0,
		);
		await app.stop();

		assertClaim({
			claim: "the handler receives the emitted event, by id",
			actual: handler.events.items.map((event) => event.id),
			expected: ["skeleton-1"],
		});
	},
	"carries an event emitted while its subscription is stopped to the next start":
		async (fixture: ContractFixture) => {
			const first = fixture.instance();
			subscribe(first, fixture, fixture.handler());
			await first.start();
			await first.stop();
			const producer = fixture.instance();
			declareTopic(producer, fixture);
			await producer.start();
			await producer.emit(fixture.topic, "while stopped", {
				id: "skeleton-2",
			});
			await producer.stop();
			const next = fixture.instance();
			const handler = fixture.handler();
			subscribe(next, fixture, handler);

			await next.start();

			await fixture.until(
				"the next start handles the event emitted while stopped",
				() => handler.events.items.length > 0,
			);

			assertClaim({
				claim: "the next start handles the event emitted while stopped, by id",
				actual: handler.events.items.map((event) => event.id),
				expected: ["skeleton-2"],
			});
		},
	"refuses an emit before start and after stop as disconnected": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		declareTopic(app, fixture);
		const refusal = (error: unknown) =>
			error instanceof PublishRefusedError ? error.reason : error;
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
