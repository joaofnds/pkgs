import {
	Codec,
	EventHandler,
	Flume,
	JsonCodec,
	ParkedMessage,
	PermanentFailure,
} from "@joaofnds/flume";
import { FakeProbe, MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";
import { ending } from "../ending";
import { listed } from "../listed";
import { latestRetryStartMs } from "../retry-curve";

const json = new JsonCodec();
const undecodable: Codec = {
	encodeInto: (value, destination) => json.encodeInto(value, destination),
	decode: () => {
		throw new PermanentFailure("the payload cannot be decoded");
	},
};

function parkedFor(message: ParkedMessage): unknown {
	if (message.kind === "undecodable") return message.error;

	return [message.eventId?.value, message.cause];
}

async function charging(
	fixture: ContractFixture,
	app: Flume,
	handler: EventHandler,
): Promise<void> {
	app.topic(fixture.topic);
	app.on(fixture.topic, "charge", handler, { leaseMs: MIN_LEASE_MS });
	await app.start();
}

interface ParkedCharges {
	readonly app: Flume;
	readonly other: Flume;
	readonly charge: CollectingHandler;
	readonly refund: CollectingHandler;
}

async function twoInstancesParkingEveryCharge(
	fixture: ContractFixture,
): Promise<ParkedCharges> {
	const probe = new FakeProbe();
	const app = fixture.instance({ probe });
	let fixed = false;
	const charge = fixture.handler(async (event) => {
		if (fixed) return;

		if (event.deliveryCount === 1)
			throw new Error("the payment provider is unreachable");

		throw new PermanentFailure("the order cannot be charged");
	});
	const refund = fixture.handler();

	app.topic(fixture.topic);
	app.on(fixture.topic, "charge", charge, { leaseMs: MIN_LEASE_MS });
	app.on(fixture.topic, "refund", refund);
	await app.start();
	const other = fixture.instance({ probe });

	await charging(fixture, other, charge);

	for (const id of ["first", "second", "third"])
		await app.emit(fixture.topic, id, { id });
	await fixture.poll(
		"every charge parks after its retry",
		() => probe.parkedCalls.length === 3,
		{
			afterMs: latestRetryStartMs({
				failedAttempt: 1,
				retryLatenessMs: fixture.retryLatenessMs,
			}),
		},
	);
	fixed = true;

	return { app, other, charge, refund };
}

export const parkingCases = {
	"parks a delivery whose handler throws PermanentFailure on its first delivery":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			const handler = fixture.handler(async () => {
				throw new PermanentFailure("the order cannot be charged");
			});
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", handler);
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
					runs: handler.events.items.map((event) => event.deliveryCount),
					parked: probe.parkedCalls.map((call) => call.cause),
				},
				expected: { runs: [1], parked: ["permanent-failure"] },
			});
		},

	"parks a delivery its codec refuses with PermanentFailure on its first delivery without running its handler":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe, codec: undecodable });
			const handler = fixture.handler();
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", handler);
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
					parked: probe.parkedCalls.map((call) => [
						call.cause,
						call.msg.deliveryCount,
					]),
				},
				expected: { runs: 0, parked: [["invalid-envelope", 1]] },
			});
		},

	"lists a subscription's parked messages oldest first, a page at a time, each with its cause and delivery count, and none of a sibling subscription's":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			const charge = fixture.handler(async () => {
				throw new PermanentFailure("the order cannot be charged");
			});
			const refund = fixture.handler(async (event) => {
				if (event.id === "second")
					throw new PermanentFailure("the refund cannot be issued");
			});
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", charge);
			app.on(fixture.topic, "refund", refund);
			await app.start();

			for (const [parks, id] of ["first", "second", "third"].entries()) {
				await app.emit(fixture.topic, id, { id });
				await fixture.poll(
					`${id} is parked`,
					() =>
						probe.parkedCalls.filter((call) => call.sub.name === "charge")
							.length > parks,
				);
			}
			await fixture.poll("the sibling parks second", () =>
				probe.parkedCalls.some((call) => call.sub.name === "refund"),
			);
			const firstPage = await app.parked(fixture.topic, "charge", {
				limit: 2,
			});
			const secondPage = await app.parked(fixture.topic, "charge", {
				limit: 2,
				after: firstPage[1]?.position,
			});
			const sibling = await app.parked(fixture.topic, "refund", {
				limit: 100,
			});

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
			const declines = fixture.handler(async () => {
				throw new PermanentFailure("the order cannot be charged");
			});
			const dyingProbe = new FakeProbe();
			const dying = await fixture.instanceRefusingAcknowledgements({
				probe: dyingProbe,
			});
			await charging(fixture, dying, declines);
			await dying.emit(fixture.topic, 1, { id: "order-1" });
			await fixture.poll(
				"the dying instance's park is answered",
				() =>
					dyingProbe.parkedCalls.length + dyingProbe.parkFailedCalls.length > 0,
			);
			await dying.stop();
			const probe = new FakeProbe();
			const survivor = fixture.instance({ probe });

			await charging(fixture, survivor, declines);
			await fixture.poll(
				"the surviving instance parks the delivery",
				() => probe.parkedCalls.length > 0,
				{ afterMs: MIN_LEASE_MS + fixture.retryLatenessMs },
			);
			const parked = await survivor.parked(fixture.topic, "charge", {
				limit: 100,
			});

			assertClaim({
				claim: "the subscription holds one parked message for the delivery",
				actual: parked.map(parkedFor),
				expected: [["order-1", "permanent-failure"]],
			});
		},

	"ends a subscription as lost when its park finds the parking deleted outside flume, and parks the delivery it left pending once a recreate makes the parking again":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			const holding = fixture.gate();
			const declines = fixture.handler(async (event) => {
				if (event.deliveryCount === 1) await holding.passed;
				throw new PermanentFailure("the order cannot be charged");
			});
			app.topic(fixture.topic);
			const charge = app.on(fixture.topic, "charge", declines, {
				leaseMs: MIN_LEASE_MS,
			});
			await app.start();
			await app.emit(fixture.topic, 1, { id: "order-1" });
			await fixture.until(
				"the handler holds the delivery",
				() => declines.events.items.length === 1,
			);
			await fixture.deleteParking("charge");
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
			recreating.on(fixture.topic, "charge", declines, {
				leaseMs: MIN_LEASE_MS,
			});
			await recreating.declare({
				recreate: [{ topic: fixture.topic, subscription: "charge" }],
			});
			const laterProbe = new FakeProbe();
			const later = fixture.instance({ probe: laterProbe });

			await charging(fixture, later, declines);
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
						await later.parked(fixture.topic, "charge", { limit: 100 })
					).map(parkedFor),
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
			const declines = fixture.handler(() => {
				throw new PermanentFailure("the order cannot be charged");
			});
			const audit = fixture.handler();
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", declines);
			app.on(fixture.topic, "audit", audit);
			await app.start();
			await fixture.deleteParking("charge");

			await app.emit(fixture.topic, 1, { id: "order-1" });
			await fixture.poll(
				"the park that found the parking deleted is counted",
				() =>
					probe.parkedExpiredCalls.length > 0 &&
					(app.status().gaps.find((gaps) => gaps.subscription === "charge")
						?.parkedUnknown.count ?? 0) > 0,
			);
			await app.emit(fixture.topic, 2, { id: "after-1" });
			await fixture.until(
				"a sibling handles an event emitted after the count",
				() => audit.events.items.some((event) => event.id === "after-1"),
			);

			assertClaim({
				claim:
					"status() and the probe carry one unknown count of expired parked messages for the subscription, and no gap",
				actual: {
					status: app.status().gaps.map((gaps) => ({
						subscription: gaps.subscription,
						unknown: gaps.unknown.count,
						parkedUnknown: gaps.parkedUnknown.count,
					})),
					expired: probe.parkedExpiredCalls.map(
						({ subscription, count, bound }) => ({
							subscription,
							count,
							bound,
						}),
					),
					gaps: probe.gapCalls.length,
				},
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
			earlier.on(fixture.topic, "charge", fixture.handler());
			await earlier.start();
			await earlier.stop();
			await fixture.deleteParking("charge");
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			app.topic(fixture.topic);
			const charge = app.on(fixture.topic, "charge", fixture.handler());

			await app.start();
			await fixture.poll(
				"the lost parking is counted",
				() => (app.status().gaps[0]?.parkedUnknown.count ?? 0) > 0,
			);

			assertClaim({
				claim:
					"the start ends the subscription as lost, and status() and the probe carry one unknown count of expired parked messages for it, and no gap",
				actual: {
					ending: ending(charge.state),
					status: app.status().gaps.map((gaps) => ({
						subscription: gaps.subscription,
						unknown: gaps.unknown.count,
						parkedUnknown: gaps.parkedUnknown.count,
					})),
					expired: probe.parkedExpiredCalls.map(
						({ subscription, count, bound }) => ({
							subscription,
							count,
							bound,
						}),
					),
					gaps: probe.gapCalls.length,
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

			const first = await app.redrive(fixture.topic, "charge", { limit: 2 });
			const overlapping = await Promise.all(
				[app, other].map((instance) =>
					instance.redrive(fixture.topic, "charge", { limit: 100 }),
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
					refunds: refund.events.items.map((event) => event.id).sort(),
					parked: (
						await app.parked(fixture.topic, "charge", { limit: 100 })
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
			const declining = (id: string) =>
				fixture.handler(async (event) => {
					if (event.id === id)
						throw new PermanentFailure("the order cannot be charged");
				});
			const outer = fixture.instance({ namespace: "a.b", probe });
			outer.topic(fixture.topic);
			outer.on(fixture.topic, "c", declining("first"));
			const inner = fixture.instance({ namespace: "a", probe });
			inner.on(fixture.topic, "b.c", declining("second"));
			await outer.start();
			await inner.start();

			for (const id of ["first", "second"])
				await outer.emit(fixture.topic, id, { id });
			await fixture.poll(
				"each subscription parks one message",
				() => probe.parkedCalls.length === 2,
			);

			assertClaim({
				claim: "each subscription lists only the message it parked itself",
				actual: {
					outer: (await outer.parked(fixture.topic, "c", { limit: 100 })).map(
						listed,
					),
					inner: (await inner.parked(fixture.topic, "b.c", { limit: 100 })).map(
						listed,
					),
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
			const declines = fixture.handler(async () => {
				throw new PermanentFailure("the order cannot be charged");
			});
			await charging(fixture, app, declines);
			await app.emit(fixture.topic, 1, { id: "first" });
			await fixture.poll("first is parked", () => probe.parkedCalls.length > 0);
			await fixture.storeParkedRecord(
				"charge",
				new TextEncoder().encode("not a dead letter"),
			);

			await app.emit(fixture.topic, 2, { id: "second" });
			await fixture.poll(
				"second is parked",
				() => probe.parkedCalls.length > 1,
			);
			const parked = await app.parked(fixture.topic, "charge", { limit: 100 });

			assertClaim({
				claim:
					"the listing holds the undecodable record between the two parked messages, with the error that refused it",
				actual: parked.map((message) =>
					message.kind === "undecodable"
						? message.error.name
						: message.eventId?.value,
				),
				expected: ["first", "InvalidDeadLetterError", "second"],
			});
		},
};
