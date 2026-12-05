import {
	Codec,
	EventHandler,
	Flume,
	JsonCodec,
	MIN_LEASE_MS,
	ParkedMessage,
	PermanentFailure,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { ending } from "../ending";
import { listed } from "../listed";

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
};
