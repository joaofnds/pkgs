import { FakeProbe, MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { declines } from "../handlers/declines";
import { declinesAfter } from "../handlers/declines-after";
import { declinesEvent } from "../handlers/declines-event";
import { ending } from "../readings/ending";
import { listed } from "../readings/listed";
import { lostParkingsOf } from "../readings/lost-parkings-of";
import { parkedCause } from "../readings/parked-cause";
import { parkedExpiriesOf } from "../readings/parked-expiries-of";
import { parkedId } from "../readings/parked-id";
import { parksOf } from "../readings/parks-of";
import { charging } from "../setups/charging";
import { emitUnderOwnIds } from "../setups/emit-under-own-ids";
import { twoInstancesParkingEveryCharge } from "../setups/two-instances-parking-every-charge";
import { UndecodableCodec } from "../undecodable-codec";

export const parkingCases = {
	"parks a delivery whose handler throws PermanentFailure on its first delivery":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			const handler = fixture.handler(declines);
			app.topic(fixture.topic);
			app.on({ topic: fixture.topic, subscription: "charge" }, handler);
			await app.start();

			await app.emit(fixture.topic, 1);
			await fixture.poll(
				"the delivery is parked",
				() => probe.parkedCalls.length > 0,
			);

			assertClaim({
				claim:
					"the handler runs once, then the delivery parks as a permanent failure",
				actual: {
					runs: handler.deliveryCounts,
					parked: probe.parkedCalls.map((call) => call.cause),
				},
				expected: { runs: [1], parked: ["permanent-failure"] },
			});
		},

	"parks a delivery its codec refuses with PermanentFailure on its first delivery without running its handler":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe, codec: new UndecodableCodec() });
			const handler = fixture.handler();
			app.topic(fixture.topic);
			app.on({ topic: fixture.topic, subscription: "charge" }, handler);
			await app.start();

			await app.emit(fixture.topic, 1);
			await fixture.poll(
				"the delivery is parked",
				() => probe.parkedCalls.length > 0,
			);

			assertClaim({
				claim:
					"the delivery parks at once as an invalid envelope and its handler never runs",
				actual: {
					runs: handler.events.items.length,
					parked: parksOf(probe),
				},
				expected: { runs: 0, parked: [["invalid-envelope", 1]] },
			});
		},

	"lists a subscription's parked messages oldest first, a page at a time, each with its cause and delivery count, and none of a sibling subscription's":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			const charge = fixture.handler(declines);
			const refund = fixture.handler(declinesEvent("second"));
			app.topic(fixture.topic);
			app.on({ topic: fixture.topic, subscription: "charge" }, charge, {
				slots: 1,
			});
			app.on({ topic: fixture.topic, subscription: "refund" }, refund);
			await app.start();

			await emitUnderOwnIds(app, fixture.topic, ["first", "second", "third"]);
			await fixture.poll(
				"both subscriptions park what they decline",
				() => probe.parkedCalls.length === 4,
			);
			const firstPage = await app.parked(
				{ topic: fixture.topic, subscription: "charge" },
				{
					limit: 2,
				},
			);
			const secondPage = await app.parked(
				{ topic: fixture.topic, subscription: "charge" },
				{
					limit: 2,
					after: firstPage[1]?.position,
				},
			);
			const sibling = await app.parked(
				{ topic: fixture.topic, subscription: "refund" },
				{
					limit: 100,
				},
			);

			assertClaim({
				claim:
					"each page lists the subscription's own parked messages oldest first, and the next page starts after the last position listed",
				actual: {
					firstPage: firstPage.map(listed),
					secondPage: secondPage.map(listed),
					sibling: sibling.map(listed),
				},
				expected: {
					firstPage: [
						["first", "permanent-failure", 1],
						["second", "permanent-failure", 1],
					],
					secondPage: [["third", "permanent-failure", 1]],
					sibling: [["second", "permanent-failure", 1]],
				},
			});
		},

	"parks a delivery once when the instance that parked it dies before acknowledging it, and another instance parks it again":
		async (fixture: ContractFixture) => {
			const declining = fixture.handler(declines);
			const dyingProbe = new FakeProbe();
			const dying = await fixture.instanceRefusingAcknowledgements({
				probe: dyingProbe,
			});
			await charging(fixture, dying, declining);
			await dying.emit(fixture.topic, 1, { id: "order-1" });
			await fixture.poll(
				"the dying instance's park is answered",
				() =>
					dyingProbe.parkedCalls.length + dyingProbe.parkFailedCalls.length > 0,
			);
			await dying.stop();
			const probe = new FakeProbe();
			const survivor = fixture.instance({ probe });

			await charging(fixture, survivor, declining);
			await fixture.poll(
				"the surviving instance parks the delivery",
				() => probe.parkedCalls.length > 0,
				{ afterMs: MIN_LEASE_MS + fixture.retryLatenessMs },
			);
			const parked = await survivor.parked(
				{ topic: fixture.topic, subscription: "charge" },
				{
					limit: 100,
				},
			);

			assertClaim({
				claim: "the subscription holds one parked message for the delivery",
				actual: parked.map(parkedCause),
				expected: [["order-1", "permanent-failure"]],
			});
		},

	"ends a subscription as lost when its park finds the parking deleted outside flume, and parks the delivery it left pending once a recreate makes the parking again":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			const holding = fixture.holds.gate();
			const declining = fixture.handler(declinesAfter(holding));
			app.topic(fixture.topic);
			const charge = app.on(
				{ topic: fixture.topic, subscription: "charge" },
				declining,
				{
					leaseMs: MIN_LEASE_MS,
				},
			);
			await app.start();
			await app.emit(fixture.topic, 1, { id: "order-1" });
			await fixture.until(
				"the handler holds the delivery",
				() => declining.events.items.length === 1,
			);
			await fixture.parking.delete("charge");
			holding.open();
			await fixture.poll(
				"the park fails and the subscription ends",
				() =>
					probe.parkFailedCalls.length > 0 &&
					charge.state.status === "terminal",
			);
			const afterPark = ending(charge.state);
			await app.stop();
			const recreating = fixture.instance();
			recreating.topic(fixture.topic);
			recreating.on(
				{ topic: fixture.topic, subscription: "charge" },
				declining,
				{
					leaseMs: MIN_LEASE_MS,
				},
			);
			await recreating.declare({
				recreate: [{ topic: fixture.topic, subscription: "charge" }],
			});
			const laterProbe = new FakeProbe();
			const later = fixture.instance({ probe: laterProbe });

			await charging(fixture, later, declining);
			await fixture.poll(
				"the recreated subscription parks the delivery",
				() => laterProbe.parkedCalls.length > 0,
				{ afterMs: MIN_LEASE_MS + fixture.retryLatenessMs },
			);

			assertClaim({
				claim:
					"the park that found the parking deleted ends the subscription as lost, and the delivery it left pending parks once",
				actual: {
					afterPark,
					parked: (
						await later.parked(
							{ topic: fixture.topic, subscription: "charge" },
							{ limit: 100 },
						)
					).map(parkedCause),
				},
				expected: {
					afterPark: { reason: "lost", cause: "TopologyLostError" },
					parked: [["order-1", "permanent-failure"]],
				},
			});
		},

	"counts an unknown number of expired parked messages for a subscription whose park finds its parking deleted, and no gap":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			const declining = fixture.handler(declines);
			const audit = fixture.handler();
			app.topic(fixture.topic);
			app.on({ topic: fixture.topic, subscription: "charge" }, declining);
			app.on({ topic: fixture.topic, subscription: "audit" }, audit);
			await app.start();
			await fixture.parking.delete("charge");

			await app.emit(fixture.topic, 1, { id: "order-1" });
			await fixture.poll(
				"the park that found the parking deleted is counted",
				() =>
					probe.parkedExpiredCalls.length > 0 &&
					lostParkingsOf(app, "charge") > 0,
			);
			await app.emit(fixture.topic, 2, { id: "after-1" });
			await fixture.until(
				"a sibling handles an event emitted after the count",
				() => audit.ids.includes("after-1"),
			);

			assertClaim({
				claim:
					"status() and the probe carry one unknown count of expired parked messages for the subscription, and no gap",
				actual: parkedExpiriesOf(app, probe),
				expected: {
					status: [{ subscription: "charge", unknown: 0, parkedUnknown: 1 }],
					expired: [{ subscription: "charge", count: 1, bound: "unknown" }],
					gaps: 0,
				},
			});
		},

	"ends as lost and counts an unknown number of expired parked messages, and no gap, for a subscription whose parking was deleted while no instance ran":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic);
			earlier.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);
			await earlier.start();
			await earlier.stop();
			await fixture.parking.delete("charge");
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			app.topic(fixture.topic);
			const charge = app.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);

			await app.start();
			await fixture.poll(
				"the lost parking is counted",
				() => lostParkingsOf(app, "charge") > 0,
			);

			assertClaim({
				claim:
					"the start ends the subscription as lost, and status() and the probe carry one unknown count of expired parked messages for it, and no gap",
				actual: {
					ending: ending(charge.state),
					...parkedExpiriesOf(app, probe),
				},
				expected: {
					ending: { reason: "lost", cause: "TopologyLostError" },
					status: [{ subscription: "charge", unknown: 0, parkedUnknown: 1 }],
					expired: [{ subscription: "charge", count: 1, bound: "unknown" }],
					gaps: 0,
				},
			});
		},

	"redrives a subscription's parked messages back to it alone as first attempts, each once however many instances redrive at once":
		async (fixture: ContractFixture) => {
			const { app, other, charge, refund } =
				await twoInstancesParkingEveryCharge(fixture);

			const first = await app.redrive(
				{ topic: fixture.topic, subscription: "charge" },
				{ limit: 2 },
			);
			const overlapping = await Promise.all(
				[app, other].map((instance) =>
					instance.redrive(
						{ topic: fixture.topic, subscription: "charge" },
						{ limit: 100 },
					),
				),
			);
			await fixture.poll(
				"every redriven charge runs",
				() => charge.events.items.length >= 9,
			);

			assertClaim({
				claim:
					"each parked charge runs once more as its first attempt, no refund runs again, and the parking is left empty",
				actual: {
					moved: {
						first: first.moved,
						overlapping: overlapping[0].moved + overlapping[1].moved,
					},
					skipped: [first, ...overlapping].flatMap((result) => result.skipped),
					charges: charge.events.items
						.map((event) => `${event.id}@${event.deliveryCount}`)
						.sort(),
					refunds: refund.ids.sort(),
					parked: (
						await app.parked(
							{ topic: fixture.topic, subscription: "charge" },
							{ limit: 100 },
						)
					).map(listed),
				},
				expected: {
					moved: { first: 2, overlapping: 1 },
					skipped: [],
					charges: [
						"first@1",
						"first@1",
						"first@2",
						"second@1",
						"second@1",
						"second@2",
						"third@1",
						"third@1",
						"third@2",
					],
					refunds: ["first", "second", "third"],
					parked: [],
				},
			});
		},

	"keeps the parked messages of two subscriptions apart when one's namespace and name join into the other's":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const outer = fixture.instance({ namespace: "a.b", probe });
			outer.topic(fixture.topic);
			outer.on(
				{ topic: fixture.topic, subscription: "c" },
				fixture.handler(declinesEvent("first")),
			);
			const inner = fixture.instance({ namespace: "a", probe });
			inner.on(
				{ topic: fixture.topic, subscription: "b.c" },
				fixture.handler(declinesEvent("second")),
			);
			await outer.start();
			await inner.start();

			await emitUnderOwnIds(outer, fixture.topic, ["first", "second"]);
			await fixture.poll(
				"each subscription parks one message",
				() => probe.parkedCalls.length === 2,
			);

			assertClaim({
				claim: "each subscription lists only the message it parked itself",
				actual: {
					outer: (
						await outer.parked(
							{ topic: fixture.topic, subscription: "c" },
							{ limit: 100 },
						)
					).map(listed),
					inner: (
						await inner.parked(
							{ topic: fixture.topic, subscription: "b.c" },
							{ limit: 100 },
						)
					).map(listed),
				},
				expected: {
					outer: [["first", "permanent-failure", 1]],
					inner: [["second", "permanent-failure", 1]],
				},
			});
		},

	"lists a parked record whose bytes do not decode, in its place among the subscription's parked messages, with the error that refused them":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			const declining = fixture.handler(declines);
			await charging(fixture, app, declining);
			await app.emit(fixture.topic, 1, { id: "first" });
			await fixture.poll("first is parked", () => probe.parkedCalls.length > 0);
			await fixture.parking.store(
				"charge",
				new TextEncoder().encode("not a dead letter"),
			);

			await app.emit(fixture.topic, 2, { id: "second" });
			await fixture.poll(
				"second is parked",
				() => probe.parkedCalls.length > 1,
			);
			const parked = await app.parked(
				{ topic: fixture.topic, subscription: "charge" },
				{ limit: 100 },
			);

			assertClaim({
				claim:
					"the listing holds the undecodable record between the two parked messages, with the error that refused it",
				actual: parked.map(parkedId),
				expected: ["first", "InvalidDeadLetterError", "second"],
			});
		},
};
