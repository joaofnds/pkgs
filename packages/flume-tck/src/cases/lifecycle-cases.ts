import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";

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
};
