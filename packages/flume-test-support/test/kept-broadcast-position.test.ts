import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	JsonCodec,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";
import { BroadcastPositions } from "../src/broadcast-positions";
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

const TOPIC = "orders";

function positionsOn(server: FakeServer): BroadcastPositions {
	return {
		has: async (position) =>
			server
				.instancePositions(position.subscription.topic, 0)
				.some(({ instanceId }) => instanceId === position.instanceId),
	};
}

describe(requireBroadcastPositionKept, () => {
	let server: FakeServer;
	let app: LedgerInstance;
	let destination: LedgerDestination;

	beforeEach(async () => {
		server = new FakeServer({ clock: new SystemClock() });
		const ledger = new DeliveryLedger({
			clock: new SystemClock(),
			random: new SystemRandom(),
			storedEvents: { has: async () => false },
		});
		app = ledger.instance({
			namespace: "ns",
			broker: (instance) => server.connect(instance),
			codec: new JsonCodec(),
		});
		app.flume.topic(TOPIC);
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
			positionsOn(server),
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
			await pollUntil(
				"the instance reports a gap of unknown size",
				() => app.flume.status().gaps.some((gap) => gap.unknown.count > 0),
				5_000,
			);
		});

		it("rejects with the position", async () => {
			const kept = requireBroadcastPositionKept(
				positionsOn(server),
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
});
