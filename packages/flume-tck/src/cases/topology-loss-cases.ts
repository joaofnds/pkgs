import {
	DeclarationIncompleteError,
	PublishRejectedError,
} from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { ending } from "../ending";
import { outcomeOf } from "../outcome";

const LOST = { reason: "lost", cause: "TopologyLostError" };

function rejectionReason(error: unknown): unknown {
	return error instanceof PublishRejectedError ? error.reason : error;
}

function undeclared(error: unknown): unknown {
	return error instanceof DeclarationIncompleteError ? error.targets : error;
}

export const topologyLossCases = {
	"ends a running subscription as lost when its position is deleted and keeps its sibling handling events":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.topic(fixture.topic);
			const charge = app.on(fixture.topic, "charge", fixture.handler());
			const auditHandler = fixture.handler();
			app.on(fixture.topic, "audit", auditHandler);
			await app.start();

			await fixture.deletePosition("charge");
			await fixture.poll(
				"the subscription whose position was deleted ends",
				() => charge.state.status === "terminal",
			);
			await app.emit(fixture.topic, "after", { id: "after-1" });
			await fixture.until(
				"the sibling handles an event emitted after the loss",
				() => auditHandler.events.items.length > 0,
			);

			assertClaim({
				claim:
					"the subscription ends as lost with a TopologyLostError and its sibling handles the next event",
				actual: {
					charge: ending(charge.state),
					audit: auditHandler.events.items.map((event) => event.id),
				},
				expected: { charge: LOST, audit: ["after-1"] },
			});
		},

	"ends every running subscription of a topic as lost when its stream is deleted":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.topic(fixture.topic);
			const charge = app.on(fixture.topic, "charge", fixture.handler());
			const audit = app.on(fixture.topic, "audit", fixture.handler());
			await app.start();

			await fixture.deleteTopic();
			await fixture.poll(
				"both subscriptions of the deleted topic end",
				() =>
					charge.state.status === "terminal" &&
					audit.state.status === "terminal",
			);

			assertClaim({
				claim:
					"each subscription of the deleted topic ends as lost with a TopologyLostError",
				actual: [ending(charge.state), ending(audit.state)],
				expected: [LOST, LOST],
			});
		},

	"rejects an emit to a topic whose stream was deleted as lost": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		app.topic(fixture.topic);
		await app.start();
		await fixture.deleteTopic();

		const outcome = await app
			.emit(fixture.topic, "after")
			.then(() => "stored", rejectionReason);

		assertClaim({
			claim: "the emit is rejected with reason lost",
			actual: outcome,
			expected: "lost",
		});
	},

	"ends a subscription new to a topic whose stream was deleted as lost": async (
		fixture: ContractFixture,
	) => {
		const owner = fixture.instance();
		owner.topic(fixture.topic);
		await owner.start();
		await owner.stop();
		await fixture.deleteTopic();
		const app = fixture.instance();
		const charge = app.on(fixture.topic, "charge", fixture.handler());

		await app.start();

		assertClaim({
			claim:
				"the start ends the new subscription as lost with a TopologyLostError",
			actual: ending(charge.state),
			expected: LOST,
		});
	},

	"ends a subscription whose position was deleted as lost on the next start":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic);
			earlier.on(fixture.topic, "charge", fixture.handler());
			await earlier.start();
			await earlier.stop();
			await fixture.deletePosition("charge");
			const later = fixture.instance();
			later.topic(fixture.topic);
			const charge = later.on(fixture.topic, "charge", fixture.handler());

			await later.start();

			assertClaim({
				claim:
					"the next start ends the subscription as lost with a TopologyLostError",
				actual: ending(charge.state),
				expected: LOST,
			});
		},

	"rejects a declare naming a subscription whose position was deleted as lost, and leaves it deleted":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic);
			earlier.on(fixture.topic, "charge", fixture.handler());
			await earlier.declare();
			await fixture.deletePosition("charge");
			const later = fixture.instance();
			later.topic(fixture.topic);
			later.on(fixture.topic, "charge", fixture.handler());

			const refusal = undeclared(await outcomeOf(later.declare()));

			assertClaim({
				claim:
					"the declare rejects naming the subscription as lost and creates no position for it",
				actual: {
					refusal,
					position: await fixture.positionPresent("charge"),
				},
				expected: {
					refusal: [
						{ topic: fixture.topic, subscription: "charge", reason: "lost" },
					],
					position: false,
				},
			});
		},

	"recreates a topic whose stream was deleted, and a subscription recreated beside it handles new events":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic);
			earlier.on(fixture.topic, "charge", fixture.handler());
			await earlier.declare();
			await fixture.deleteTopic();
			const recreating = fixture.instance();
			recreating.topic(fixture.topic);
			recreating.on(fixture.topic, "charge", fixture.handler());

			const recreated = await outcomeOf(
				recreating.declare({
					recreate: [
						{ topic: fixture.topic },
						{ topic: fixture.topic, subscription: "charge" },
					],
				}),
			);

			assertClaim({
				claim: "the recreate of the topic and its subscription resolves",
				actual: undeclared(recreated),
				expected: "resolved",
			});
			const later = fixture.instance();
			later.topic(fixture.topic);
			const charge = fixture.handler();
			later.on(fixture.topic, "charge", charge);
			await later.start();
			await later.emit(fixture.topic, "fresh", { id: "fresh-1" });
			await fixture.until(
				"the recreated subscription handles the event emitted after the recreate",
				() => charge.events.items.length > 0,
			);
			assertClaim({
				claim:
					"the recreated subscription handles only the event emitted after the recreate",
				actual: charge.events.items.map((event) => event.id),
				expected: ["fresh-1"],
			});
		},
};
