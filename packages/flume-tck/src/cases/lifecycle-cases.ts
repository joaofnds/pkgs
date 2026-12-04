import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";

export const lifecycleCases = {
	"settles each delivery across successive consumer lifetimes on one broker":
		async (fixture: ContractFixture) => {
			const lifetimes = [1, 2, 3].map(() => fixture.handler());

			for (const [index, handler] of lifetimes.entries()) {
				const app = fixture.instance();
				app.on(fixture.topic, "charge", handler);
				await app.start();
				await app.emit(fixture.topic, index + 1);
				await fixture.until(`lifetime ${index + 1} handles its event`, () =>
					handler.events.items.some((event) => event.payload === index + 1),
				);
				await app.stop();
			}

			assertClaim({
				claim: "each lifetime handles only its own event",
				actual: lifetimes.map((handler) =>
					handler.events.items.map((event) => event.payload),
				),
				expected: [[1], [2], [3]],
			});
		},
};
