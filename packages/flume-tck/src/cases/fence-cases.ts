import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { listed } from "../readings/listed";
import { oneSlotCharge } from "../setups/one-slot-charge";
import { pausedWhileAnotherClaims } from "../setups/paused-while-another-claims";

const LONG_LEASE_MS = 60_000;

export const fenceCases = {
	"fences a holder paused past its lease, which then hands nothing back":
		async (fixture: ContractFixture) => {
			const delivery = await pausedWhileAnotherClaims(fixture);

			delivery.paused.finish("fails");
			await fixture.until(
				"the paused holder's hand-back is answered",
				() => delivery.pause.handBacks.items.length === 1,
			);

			assertClaim({
				claim: "the claiming instance runs the delivery as attempt 2",
				actual: delivery.runs.items,
				expected: [
					{ holder: "paused", deliveryCount: 1 },
					{ holder: "claiming", deliveryCount: 2 },
				],
			});
			assertClaim({
				claim:
					"every extension the paused holder makes once it resumes finds the delivery fenced",
				actual: [...new Set(delivery.pause.extensions.items)],
				expected: ["fenced"],
			});
			assertClaim({
				claim: "the paused holder's hand-back finds the delivery fenced",
				actual: delivery.pause.handBacks.items,
				expected: ["fenced"],
			});
		},

	"hands a paused holder's delivery over once the lease a reconcile shortened ends":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			oneSlotCharge(fixture, earlier, {
				handler: fixture.handler(),
				leaseMs: LONG_LEASE_MS,
			});
			await earlier.declare();
			const reconciling = fixture.instance();
			oneSlotCharge(fixture, reconciling, {
				handler: fixture.handler(),
				leaseMs: MIN_LEASE_MS,
			});
			await reconciling.declare({ reconcile: true });

			const delivery = await pausedWhileAnotherClaims(fixture);

			assertClaim({
				claim:
					"the claiming instance runs the delivery as attempt 2 once the reconciled lease has passed",
				actual: delivery.runs.items,
				expected: [
					{ holder: "paused", deliveryCount: 1 },
					{ holder: "claiming", deliveryCount: 2 },
				],
			});
		},

	"acknowledges what a holder paused past its lease finished": async (
		fixture: ContractFixture,
	) => {
		const delivery = await pausedWhileAnotherClaims(fixture);

		delivery.paused.finish("succeeds");
		await fixture.poll(
			"the paused holder's acknowledgement is answered",
			() =>
				delivery.pausedProbe.handledCalls.length +
					delivery.pausedProbe.ackFailedCalls.length >
				0,
		);
		await fixture.resources.nothingPending("charge");

		assertClaim({
			claim: "the paused holder's acknowledgement goes through",
			actual: {
				handled: delivery.pausedProbe.handledCalls.length,
				ackFailures: delivery.pausedProbe.ackFailedCalls.map(
					({ error }) => error,
				),
			},
			expected: { handled: 1, ackFailures: [] },
		});
	},

	"parks once a delivery that a holder paused past its lease and the instance that claimed it both park":
		async (fixture: ContractFixture) => {
			const delivery = await pausedWhileAnotherClaims(fixture);

			delivery.paused.finish("parks");
			delivery.claiming.finish("parks");
			await fixture.until(
				"the paused holder's park is answered",
				() => delivery.pause.parks.items.length === 1,
			);
			await fixture.poll(
				"the claiming instance parks the delivery",
				() => delivery.claimingProbe.parkedCalls.length > 0,
			);
			const parked = await delivery.claimingApp.parked(
				{ topic: fixture.topic, subscription: "charge" },
				{
					limit: 100,
				},
			);

			assertClaim({
				claim:
					"the paused holder's park finds the delivery fenced, and the subscription holds the claiming instance's dead letter alone",
				actual: {
					pausedPark: delivery.pause.parks.items,
					parked: parked.map(listed),
				},
				expected: {
					pausedPark: ["fenced"],
					parked: [["order-1", "permanent-failure", 2]],
				},
			});
		},
};
