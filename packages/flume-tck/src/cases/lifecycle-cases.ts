import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { outcomeOf } from "../readings/outcome-of";
import { acknowledgingConsumer } from "../setups/acknowledging-consumer";
import { consumerLifetime } from "../setups/consumer-lifetime";
import { declared } from "../setups/declared";

export const lifecycleCases = {
	"settles each delivery across successive consumer lifetimes on one broker":
		async (fixture: ContractFixture) => {
			await consumerLifetime(fixture, { settled: 1, left: 2 });
			await consumerLifetime(fixture, { settled: 3, left: 4 });

			const { received } = await acknowledgingConsumer(fixture, {
				leaseMs: MIN_LEASE_MS,
			});
			await fixture.until(
				"the last consumer receives what the earlier ones left unsettled",
				() =>
					[2, 4].every((message) =>
						received.items.some(({ body }) => body[0] === message),
					),
				{ afterMs: MIN_LEASE_MS },
			);

			assertClaim({
				claim: "the last consumer receives nothing an earlier one settled",
				actual: received.items.map(({ body }) => body[0]).toSorted(),
				expected: [2, 4],
			});
		},

	"runs a deploy step's declare and retire and then starts on one instance":
		async (fixture: ContractFixture) => {
			await declared(fixture, { subscriptions: ["old-charge"] });
			const handler = fixture.handler();
			const app = fixture.instance();
			app.topic(fixture.topic);
			app.on({ topic: fixture.topic, subscription: "charge" }, handler);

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
				handler.payloads.includes(1),
			);

			assertClaim({
				claim:
					"the retire deletes the retired subscription's position and the start runs the registered one",
				actual: {
					retiredPosition:
						await fixture.resources.positionPresent("old-charge"),
					handled: handler.payloads,
				},
				expected: { retiredPosition: false, handled: [1] },
			});
		},
};
