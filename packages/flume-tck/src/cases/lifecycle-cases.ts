import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";

function outcomeOf(call: Promise<void>): Promise<unknown> {
	return call.then(
		() => "resolved",
		(error: unknown) => error,
	);
}

export const lifecycleCases = {
	"settles each delivery across successive consumer lifetimes on one broker":
		async (fixture: ContractFixture) => {
			const lifetime = async (payload: number) => {
				const handler = fixture.handler();
				const app = fixture.instance();
				app.topic(fixture.topic);
				app.on(fixture.topic, "charge", handler);
				await app.start();
				await app.emit(fixture.topic, payload);
				await fixture.until(`lifetime ${payload} handles its event`, () =>
					handler.events.items.some((event) => event.payload === payload),
				);
				await app.stop();
				return handler;
			};

			const first = await lifetime(1);
			const second = await lifetime(2);
			const third = await lifetime(3);

			assertClaim({
				claim: "each lifetime handles only its own event",
				actual: [first, second, third].map((handler) =>
					handler.events.items.map((event) => event.payload),
				),
				expected: [[1], [2], [3]],
			});
		},

	"runs a deploy step's declare and retire and then starts on one instance":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic);
			earlier.on(fixture.topic, "old-charge", fixture.handler());
			await earlier.declare();
			const handler = fixture.handler();
			const app = fixture.instance();
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", handler);

			const outcomes = [
				await outcomeOf(app.declare({ reconcile: true })),
				await outcomeOf(
					app.retire([{ topic: fixture.topic, subscription: "old-charge" }]),
				),
				await outcomeOf(app.start()),
			];

			assertClaim({
				claim:
					"the declare, the retire and the start each resolve on one instance",
				actual: outcomes,
				expected: ["resolved", "resolved", "resolved"],
			});
			await app.emit(fixture.topic, 1);
			await fixture.until("the started subscription handles its event", () =>
				handler.events.items.some((event) => event.payload === 1),
			);
			assertClaim({
				claim:
					"the retire deletes the retired subscription's position and the start runs the registered one",
				actual: {
					retiredPosition: await fixture.positionPresent("old-charge"),
					handled: handler.events.items.map((event) => event.payload),
				},
				expected: { retiredPosition: false, handled: [1] },
			});
		},
};
