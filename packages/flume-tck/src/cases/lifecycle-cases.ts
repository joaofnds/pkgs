import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";

import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { outcomeOf } from "../readings/outcome-of";
import { acknowledgingConsumer } from "../setups/acknowledging-consumer";
import { consumerLifetime } from "../setups/consumer-lifetime";
import { declared } from "../setups/declared";

export const lifecycleCases = {
	"refuses a publish before it connects as disconnected": async (
		fixture: ContractFixture,
	) => {
		await fixture.resources.createTopic();
		const broker = fixture.unconnectedBroker();

		assertClaim({
			claim: "a publish before the broker connects is refused as disconnected",
			actual: await outcomeOf(
				fixture.resources.publishThrough(broker, new Uint8Array([1])),
			),
			expected: "PublishRefusedError: disconnected",
		});
	},

	"refuses to list parked events before it connects as disconnected": async (
		fixture: ContractFixture,
	) => {
		await fixture.resources.createTopic();
		const broker = fixture.unconnectedBroker();

		assertClaim({
			claim:
				"a listing of parked events before the broker connects is refused as disconnected",
			actual: await outcomeOf(
				fixture.parking.countThrough(broker, "charge-card"),
			),
			expected: "TopologyReadRefusedError: disconnected",
		});
	},

	"refuses a publish after it closes as disconnected": async (
		fixture: ContractFixture,
	) => {
		await fixture.resources.createTopic();
		const broker = await fixture.closedBroker();

		assertClaim({
			claim: "a publish after the broker closes is refused as disconnected",
			actual: await outcomeOf(
				fixture.resources.publishThrough(broker, new Uint8Array([1])),
			),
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
