import { expect } from "bun:test";
import { ContractFixture } from "../contract-fixture";

export const routingCases = {
	"splits the work of one subscription across its competing consumers": async (
		fixture: ContractFixture,
	) => {
		const holding = fixture.gate();
		const consumers = [1, 2].map(() => fixture.handler(() => holding.passed));
		for (const handler of consumers) {
			const app = fixture.instance();
			app.on(fixture.topic, "charge", handler);
			await app.start();
		}

		await fixture.instance().emit(fixture.topic, 1);
		await fixture.instance().emit(fixture.topic, 2);
		await fixture.until("each consumer holds one event", () =>
			consumers.every((handler) => handler.events.items.length === 1),
		);

		expect(
			consumers
				.flatMap((handler) =>
					handler.events.items.map((event) => event.payload),
				)
				.toSorted(),
		).toEqual([1, 2]);
	},

	"delivers every event to each independent subscription": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		const subscriptions = ["charge", "notify"].map((name) => {
			const handler = fixture.handler();
			app.on(fixture.topic, name, handler);
			return handler;
		});
		await app.start();

		await app.emit(fixture.topic, 1);
		await app.emit(fixture.topic, 2);
		await fixture.until("each subscription handles both events", () =>
			subscriptions.every((handler) => handler.events.items.length >= 2),
		);

		expect(
			subscriptions.map((handler) =>
				handler.events.items.map((event) => event.payload),
			),
		).toEqual([
			[1, 2],
			[1, 2],
		]);
	},
};
