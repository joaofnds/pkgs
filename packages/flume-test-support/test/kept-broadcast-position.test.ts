import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode, JsonCodec, Retention } from "@joaofnds/flume";
import { FakeClock, FakeRandom, FakeServer } from "@joaofnds/flume/testing";
import { DeliveryLedger, LedgerInstance } from "../src/delivery-ledger";
import {
	positionOf,
	requireBroadcastPositionKept,
} from "../src/kept-broadcast-position";
import { LedgerDestination } from "../src/ledger-destination";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { pollUntil } from "../src/poll-until";
import { anError } from "./an-error";
import { rejectionOf } from "./rejection-of";
import { runOnClock } from "./run-on-clock";
import { serverBroadcastPositions } from "./server-broadcast-positions";

const TOPIC = "orders";
/** A topic this young is swept every 6 s, and each sweep reads the gaps every instance of the topic's subscriptions recorded. */
const TOPIC_AGE_MS = 60_000;
const SWEEP_PERIOD_MS = 6_000;

describe(requireBroadcastPositionKept, () => {
	let clock: FakeClock;
	let server: FakeServer;
	let ledger: DeliveryLedger;
	let app: LedgerInstance;
	let destination: LedgerDestination;

	beforeEach(async () => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
		ledger = new DeliveryLedger({
			clock,
			random: new FakeRandom(),
			storedEvents: { has: async () => false },
		});
		app = ledger.instance({
			namespace: "ns",
			broker: (instance) => server.connect(instance),
			codec: new JsonCodec(),
		});
		app.flume.topic(TOPIC, {
			retention: Retention.window({ maxAgeMs: TOPIC_AGE_MS }),
		});
		destination = app.subscribe(
			{ topic: TOPIC, name: "cache" },
			{ delivery: DeliveryMode.Broadcast },
		);
		await app.flume.start();
	});

	afterEach(async () => {
		await app.flume.stop();
	});

	it("accepts a position the broker holds and the instance never recreated", async () => {
		const kept = requireBroadcastPositionKept(
			serverBroadcastPositions(server),
			app,
			destination,
		);

		expect(await kept).toBeUndefined();
	});

	describe("when the broker no longer holds the position", () => {
		it("rejects with the position", async () => {
			const kept = requireBroadcastPositionKept(
				{ has: async () => false },
				app,
				destination,
			);

			expect(await rejectionOf(kept)).toEqual(
				anError(LostBroadcastPositionError, {
					position: positionOf(app, destination),
				}),
			);
		});
	});

	describe("when the instance recreated the position", () => {
		beforeEach(async () => {
			server.deleteInstancePosition(positionOf(app, destination));
			await runOnClock(
				clock,
				pollUntil(
					"the instance reports a gap of unknown size",
					() => app.flume.status().gaps.some((gap) => gap.unknown.count > 0),
					5_000,
					clock,
				),
			);
		});

		it("rejects with the position", async () => {
			const kept = requireBroadcastPositionKept(
				serverBroadcastPositions(server),
				app,
				destination,
			);

			expect(await rejectionOf(kept)).toEqual(
				anError(LostBroadcastPositionError, {
					position: positionOf(app, destination),
				}),
			);
		});
	});

	describe("when another instance of the subscription recreated its own position", () => {
		let other: LedgerInstance;

		beforeEach(async () => {
			other = ledger.instance({
				namespace: "ns",
				broker: (instance) => server.connect(instance),
				codec: new JsonCodec(),
			});
			other.flume.topic(TOPIC, {
				retention: Retention.window({ maxAgeMs: TOPIC_AGE_MS }),
			});
			const otherDestination = other.subscribe(
				{ topic: TOPIC, name: "cache" },
				{ delivery: DeliveryMode.Broadcast },
			);
			await other.flume.start();
			server.deleteInstancePosition(positionOf(other, otherDestination));
			await runOnClock(
				clock,
				pollUntil(
					"the instance reads the other instance's gap",
					() => app.flume.status().gaps.some((gap) => gap.unknown.count > 0),
					2 * SWEEP_PERIOD_MS,
					clock,
				),
			);
		});

		afterEach(async () => {
			await other.flume.stop();
		});

		it("accepts the instance's own position", async () => {
			const kept = requireBroadcastPositionKept(
				serverBroadcastPositions(server),
				app,
				destination,
			);

			expect(await kept).toBeUndefined();
		});
	});
});
