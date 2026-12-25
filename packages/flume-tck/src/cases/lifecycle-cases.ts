import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { outcomeOf } from "../readings/outcome-of";
import { acknowledgingConsumer } from "../setups/acknowledging-consumer";
import { consumerLifetime } from "../setups/consumer-lifetime";
import { declared } from "../setups/declared";

export const lifecycleCases = {
	"refuses an emit before start as disconnected": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		app.topic(fixture.topic);

		assertClaim({
			claim: "an emit before start is refused as disconnected",
			actual: await outcomeOf(app.emit(fixture.topic, "before start")),
			expected: "PublishRefusedError: disconnected",
		});
	},

	"refuses an emit after stop as disconnected": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		app.topic(fixture.topic);
		await app.start();
		await app.stop();

		assertClaim({
			claim: "an emit after stop is refused as disconnected",
			actual: await outcomeOf(app.emit(fixture.topic, "after stop")),
			expected: "PublishRefusedError: disconnected",
		});
	},

	"settles each delivery across successive consumer lifetimes on one broker":
		async (fixture: ContractFixture) => {
			await consumerLifetime(fixture, { settled: 1, left: 2 });
			await consumerLifetime(fixture, { settled: 3, left: 4 });

			const consumer = await acknowledgingConsumer(fixture, {
				leaseMs: MIN_LEASE_MS,
			});
			await fixture.until(
				"the last consumer receives what the earlier ones left unsettled",
				() =>
					[2, 4].every((message) =>
						consumer.received.items.some(({ body }) => body[0] === message),
					),
				{ afterMs: MIN_LEASE_MS },
			);

			assertClaim({
				claim: "the last consumer receives nothing an earlier one settled",
				actual: consumer.received.items.map(({ body }) => body[0]).toSorted(),
				expected: [2, 4],
			});
		},

	"runs a deploy step's declare and retire and then starts on one instance":
		async (fixture: ContractFixture) => {
			await declared(fixture, { subscriptions: ["old-charge"] });
			const app = fixture.instance();
			app.topic(fixture.topic);
			app.on(fixture.subscription("charge"), fixture.handler());

			const outcomes = [
				await outcomeOf(app.declare({ reconcile: true })),
				await outcomeOf(app.retire([fixture.subscription("old-charge")])),
				await outcomeOf(app.start()),
			];

			assertClaim({
				claim:
					"the declare, the retire and the start each resolve on one instance",
				actual: outcomes,
				expected: ["resolved", "resolved", "resolved"],
			});
		},
};
