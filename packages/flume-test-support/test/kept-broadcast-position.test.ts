import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { sweepPeriodMs } from "@joaofnds/flume/adapter/testing";
import { FakeClock, FakeRandom, FakeServer } from "@joaofnds/flume/testing";

import { DeliveryLedger } from "../src/delivery-ledger";
import {
	positionOf,
	requireBroadcastPositionKept,
} from "../src/kept-broadcast-position";
import { LedgerDestination } from "../src/ledger-destination";
import { LedgerInstance } from "../src/ledger-instance";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { pollUntil } from "../src/poll-until";
import { rejectionOf } from "../src/rejection-of";
import { runOnClock } from "../src/run-on-clock";
import { anError } from "./an-error";
import { RefusingLossRecords } from "./refusing-loss-records";
import { serverBroadcastPositions } from "./server-broadcast-positions";
import { CACHE_TOPIC_AGE_MS, startCacheInstance } from "./start-cache-instance";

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
		({ app, destination } = await startCacheInstance(ledger, (instance) =>
			server.connect(instance),
		));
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
			server.state.deleteInstancePosition(positionOf(app, destination));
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

	describe("when the instance recreated the position and the broker refused to record the loss", () => {
		let refused: LedgerInstance;

		afterEach(async () => {
			await refused.flume.stop();
		});

		it("rejects with the position", async () => {
			const reading = await startCacheInstance(
				ledger,
				(instance) => new RefusingLossRecords(server.connect(instance)),
			);
			refused = reading.app;
			const position = positionOf(refused, reading.destination);
			const positions = serverBroadcastPositions(server);
			server.state.deleteInstancePosition(position);
			await runOnClock(
				clock,
				pollUntil(
					"the instance created its position again",
					() => positions.has(position),
					5_000,
					clock,
				),
			);

			const kept = requireBroadcastPositionKept(
				positions,
				refused,
				reading.destination,
			);

			expect(await rejectionOf(kept)).toEqual(
				anError(LostBroadcastPositionError, { position }),
			);
		});
	});

	describe("when another instance of the subscription recreated its own position", () => {
		let other: LedgerInstance;

		beforeEach(async () => {
			const reading = await startCacheInstance(ledger, (instance) =>
				server.connect(instance),
			);

			other = reading.app;
			server.state.deleteInstancePosition(
				positionOf(other, reading.destination),
			);
			await runOnClock(
				clock,
				pollUntil(
					"the instance reads the other instance's gap",
					() => app.flume.status().gaps.some((gap) => gap.unknown.count > 0),
					2 * sweepPeriodMs(CACHE_TOPIC_AGE_MS),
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
