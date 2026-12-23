import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { ending } from "../readings/ending";
import { outcomeOf } from "../readings/outcome-of";
import { reportedGaps } from "../readings/reported-gaps";
import { unknownGapsOf } from "../readings/unknown-gaps-of";
import { declared } from "../setups/declared";
import { startedOwner } from "../setups/started-owner";
import { SHORTEST_WINDOW } from "../shortest-retention";

const LOST = { reason: "lost", cause: "TopologyLostError" };
const UNKNOWN_GAP = { cause: "unknown", count: 1, bound: "unknown" };

export const topologyLossCases = {
	"shows a subscription that ends on its own as terminal with its cause in status(), reports it as subscriptionEnded, and keeps its sibling handling events":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			app.topic(fixture.topic);
			const charge = app.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);
			const auditHandler = fixture.handler();
			app.on({ topic: fixture.topic, subscription: "audit" }, auditHandler);
			await app.start();

			await fixture.resources.deletePosition("charge");
			await fixture.poll(
				"the subscription whose position was deleted ends",
				() => charge.state.status === "terminal",
			);
			await app.emit(fixture.topic, "after", { id: "after-1" });
			await fixture.until(
				"the sibling handles an event emitted after the end",
				() => auditHandler.events.items.length > 0,
			);

			assertClaim({
				claim:
					"status() shows the ended subscription terminal with its cause and its sibling running, the probe reports the end once, and the sibling handles the next event",
				actual: {
					status: app.status().subscriptions.map(({ subscription, state }) => ({
						subscription,
						state: ending(state),
					})),
					reported: probe.subscriptionEndings.map(
						({ subscription, reason, cause }) => ({
							subscription,
							reason,
							cause: cause?.name,
						}),
					),
					audit: auditHandler.ids,
				},
				expected: {
					status: [
						{ subscription: "charge", state: LOST },
						{ subscription: "audit", state: "running" },
					],
					reported: [
						{
							subscription: "charge",
							reason: "lost",
							cause: "TopologyLostError",
						},
					],
					audit: ["after-1"],
				},
			});
		},

	"ends every running subscription of a topic as lost when its stream is deleted":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.topic(fixture.topic);
			const charge = app.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);
			const audit = app.on(
				{ topic: fixture.topic, subscription: "audit" },
				fixture.handler(),
			);
			await app.start();

			await fixture.resources.deleteTopic();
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

	"reports a gap of unknown size for a running subscription whose position is deleted, and none for its sibling":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			app.topic(fixture.topic);
			app.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);
			const auditHandler = fixture.handler();
			app.on({ topic: fixture.topic, subscription: "audit" }, auditHandler);
			await app.start();

			await fixture.resources.deletePosition("charge");
			await fixture.poll(
				"the subscription whose position was deleted reports its gap",
				() => probe.gapCalls.length > 0 && unknownGapsOf(app).length > 0,
			);
			await app.emit(fixture.topic, "after", { id: "after-1" });
			await fixture.until(
				"the sibling reads past the loss and handles an event emitted after it",
				() => auditHandler.events.items.length > 0,
			);

			assertClaim({
				claim:
					"status() and the probe carry one gap of unknown size for the subscription whose position was deleted, and none for its sibling",
				actual: {
					status: unknownGapsOf(app),
					reported: reportedGaps(probe),
				},
				expected: {
					status: [{ subscription: "charge", count: 1 }],
					reported: [{ subscription: "charge", ...UNKNOWN_GAP }],
				},
			});
		},

	"reports a gap of unknown size for every running subscription of a topic whose stream is deleted":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			app.topic(fixture.topic);
			app.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);
			app.on(
				{ topic: fixture.topic, subscription: "audit" },
				fixture.handler(),
			);
			await app.start();

			await fixture.resources.deleteTopic();
			await fixture.poll(
				"both subscriptions of the deleted topic report their gaps",
				() => probe.gapCalls.length === 2 && unknownGapsOf(app).length === 2,
			);

			assertClaim({
				claim:
					"status() and the probe carry one gap of unknown size for each subscription of the deleted topic",
				actual: {
					status: unknownGapsOf(app),
					reported: reportedGaps(probe),
				},
				expected: {
					status: [
						{ subscription: "audit", count: 1 },
						{ subscription: "charge", count: 1 },
					],
					reported: [
						{ subscription: "audit", ...UNKNOWN_GAP },
						{ subscription: "charge", ...UNKNOWN_GAP },
					],
				},
			});
		},

	"rejects an emit to a topic whose stream was deleted as lost": async (
		fixture: ContractFixture,
	) => {
		const app = await startedOwner(fixture, {});
		await fixture.resources.deleteTopic();

		const outcome = await outcomeOf(app.emit(fixture.topic, "after"));

		assertClaim({
			claim: "the emit is rejected with reason lost",
			actual: outcome,
			expected: "lost",
		});
	},

	"reads the length of a topic whose stream was deleted as zero": async (
		fixture: ContractFixture,
	) => {
		const app = await startedOwner(fixture, { retention: SHORTEST_WINDOW });
		await app.emit(fixture.topic, "before");
		const before = await fixture.resources.topicLength();
		await fixture.resources.deleteTopic();

		const after = await fixture.resources
			.topicLength()
			.catch((error: unknown) => error);

		assertClaim({
			claim:
				"the topic holds one message before its stream is deleted and none after",
			actual: { before, after },
			expected: { before: 1, after: 0 },
		});
	},

	"ends a subscription new to a topic whose stream was deleted as lost": async (
		fixture: ContractFixture,
	) => {
		await declared(fixture);
		await fixture.resources.deleteTopic();
		const app = fixture.instance();
		const charge = app.on(
			{ topic: fixture.topic, subscription: "charge" },
			fixture.handler(),
		);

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
			earlier.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);
			await earlier.start();
			await earlier.stop();
			await fixture.resources.deletePosition("charge");
			const later = fixture.instance();
			later.topic(fixture.topic);
			const charge = later.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);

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
			await declared(fixture, { subscriptions: ["charge"] });
			await fixture.resources.deletePosition("charge");
			const later = fixture.instance();
			later.topic(fixture.topic);
			later.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);

			const refusal = await outcomeOf(later.declare());

			assertClaim({
				claim:
					"the declare rejects naming the subscription as lost and creates no position for it",
				actual: {
					refusal,
					position: await fixture.resources.positionPresent("charge"),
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
			await declared(fixture, { subscriptions: ["charge"] });
			await fixture.resources.deleteTopic();
			const recreating = fixture.instance();
			recreating.topic(fixture.topic);
			recreating.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);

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
				actual: recreated,
				expected: "resolved",
			});

			const later = fixture.instance();
			later.topic(fixture.topic);
			const charge = fixture.handler();
			later.on({ topic: fixture.topic, subscription: "charge" }, charge);
			await later.start();
			await later.emit(fixture.topic, "fresh", { id: "fresh-1" });
			await fixture.until(
				"the recreated subscription handles the event emitted after the recreate",
				() => charge.events.items.length > 0,
			);

			assertClaim({
				claim:
					"the recreated subscription handles only the event emitted after the recreate",
				actual: charge.ids,
				expected: ["fresh-1"],
			});
		},
};
