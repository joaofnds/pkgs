import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { emitNumbered } from "../setups/emit-numbered";
import { startedProducer } from "../setups/started-producer";

export const routingCases = {
	"splits the work of one subscription across its competing consumers": async (
		fixture: ContractFixture,
	) => {
		const holding = fixture.holds.gate();
		const consumers = [
			fixture.handler(() => holding.passed),
			fixture.handler(() => holding.passed),
		];
		await Promise.all(
			consumers.map((handler) => {
				const app = fixture.instance();

				app.topic(fixture.topic);
				app.on({ topic: fixture.topic, subscription: "charge" }, handler, {
					slots: 1,
				});

				return app.start();
			}),
		);

		const producer = await startedProducer(fixture);

		await emitNumbered(producer, fixture.topic, 2);
		await fixture.until("each consumer holds one event", () =>
			consumers.every((handler) => handler.events.items.length === 1),
		);

		assertClaim({
			claim: "the consumers hold different events",
			actual: consumers.flatMap((handler) => handler.payloads).toSorted(),
			expected: [1, 2],
		});
	},

	"delivers every event to each independent subscription": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		app.topic(fixture.topic);
		const subscriptions = ["charge", "notify"].map((name) => {
			const handler = fixture.handler();

			app.on({ topic: fixture.topic, subscription: name }, handler);

			return handler;
		});
		await app.start();

		await emitNumbered(app, fixture.topic, 2);
		await fixture.until("each subscription handles both events", () =>
			subscriptions.every((handler) => handler.events.items.length >= 2),
		);

		assertClaim({
			claim: "each subscription handles each event once",
			actual: subscriptions.map((handler) => handler.payloads),
			expected: [
				[1, 2],
				[1, 2],
			],
		});
	},
};
