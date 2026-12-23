import { beforeEach, describe, expect, it } from "bun:test";
import { Topic } from "../domain/topic";
import { elapse } from "../test-support/elapse";
import { ordersSubscription } from "../test-support/orders-subscription";
import { recordSubscription } from "../test-support/record-subscription";
import { recordTopic } from "../test-support/record-topic";
import { RecordingRetentionSweep } from "../test-support/recording-retention-sweep";
import { retireKeepingPosition } from "../test-support/retire-keeping-position";
import { retireTopic } from "../test-support/retire-topic";
import { rewrittenEntry } from "../test-support/rewritten-entry";
import { SweepingInstance } from "../test-support/sweeping-instance";
import { topicAddress } from "../test-support/topic-address";
import { windowSettings } from "../test-support/window-settings";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { RetentionSweeper } from "./retention-sweeper";

const MINUTE_MS = 60_000;
const orders = new Topic("orders");
const refunds = new Topic("refunds");

describe(RetentionSweeper, () => {
	let clock: FakeClock;
	let store: RecordingRetentionSweep;
	let server: FakeServer;
	let sweeping: SweepingInstance;

	beforeEach(() => {
		clock = new FakeClock(new Date(1_000_000_000));
		store = new RecordingRetentionSweep();
		server = new FakeServer();
		sweeping = new SweepingInstance({ clock, store, server });
	});

	describe("when a subscription the topic's index lists is retired", () => {
		it("deletes the subscription's position within one period", async () => {
			const charge = ordersSubscription("charge");
			retireKeepingPosition(server, charge);
			sweeping.sweepOrdersKeptFor(MINUTE_MS);

			await elapse(clock, 4_800);

			expect(server.inspectPosition(charge)).toEqual({
				kind: "absent",
				lost: ["messages"],
			});
		});

		it("still sweeps the topic", async () => {
			retireKeepingPosition(server, ordersSubscription("charge"));
			sweeping.sweepOrdersKeptFor(MINUTE_MS);

			await elapse(clock, 4_800);

			expect(store.sweeps.length).toBe(1);
		});

		describe("when deleting the position fails", () => {
			it("reports the failure and still sweeps the topic", async () => {
				const refused = new Error("refused");
				retireKeepingPosition(server, ordersSubscription("charge"));
				server.failPositionDeletesWith(refused);
				sweeping.sweepOrdersKeptFor(MINUTE_MS);

				await elapse(clock, 4_800);

				expect({
					failures: sweeping.failures,
					sweeps: store.sweeps.length,
				}).toEqual({
					failures: [{ topic: orders, cause: refused }],
					sweeps: 1,
				});
			});
		});
	});

	describe("when the topic's entry is retired", () => {
		it("deletes the topic and the position and parked messages of each subscription its index lists", async () => {
			const charge = ordersSubscription("charge");
			server.createTopic(orders);
			server.createPosition(charge, "new");
			server.park(charge.parkingAddress(), Uint8Array.of(1), {
				delivery: "1",
				parkedAtMs: 0,
			});
			recordSubscription(server, charge);
			recordTopic(server, orders, MINUTE_MS);
			retireTopic(server, "orders");
			sweeping.sweepOrdersKeptFor(MINUTE_MS);

			await elapse(clock, 4_800);

			expect({
				topic: server.inspectTopic(orders),
				position: server.inspectPosition(charge),
				parked: server.parkedEntries(charge, { limit: 100 }),
				listed: server.listSubscriptions(orders),
			}).toEqual({
				topic: { kind: "absent" },
				position: { kind: "absent", lost: ["messages"] },
				parked: [],
				listed: [],
			});
		});

		it("sweeps nothing of it", async () => {
			recordTopic(server, orders, MINUTE_MS);
			retireTopic(server, "orders");
			sweeping.sweepOrdersKeptFor(MINUTE_MS);

			await elapse(clock, 4_800);

			expect(store.sweeps).toEqual([]);
		});

		describe("when deleting the topic fails", () => {
			it("reports the failure and deletes again next period", async () => {
				const refused = new Error("refused");
				recordTopic(server, orders, MINUTE_MS);
				retireTopic(server, "orders");
				server.createTopic(orders);
				server.failTopicDeletesWith(refused);
				sweeping.sweepOrdersKeptFor(MINUTE_MS);

				await elapse(clock, 4_800);
				await elapse(clock, 4_800);

				expect(sweeping.failures).toEqual([
					{ topic: orders, cause: refused },
					{ topic: orders, cause: refused },
				]);
			});
		});
	});

	describe.each<
		[
			string,
			{ readonly version?: number; readonly settings: Record<string, unknown> },
		]
	>([
		["holds a value outside its bounds", { settings: { maxAgeMs: 0 } }],
		["is of a version it does not support", { version: 2, settings: {} }],
	])("when the topic's entry %s", (_, change) => {
		it("removes nothing of it, deletes no position its index lists, and sweeps every other topic", async () => {
			const charge = ordersSubscription("charge");
			retireKeepingPosition(server, charge);
			recordTopic(server, orders, MINUTE_MS);
			rewrittenEntry(server, topicAddress("orders"), change);
			const started = sweeping.sweeper(0);
			started.track(refunds);
			started.govern(windowSettings(MINUTE_MS, [orders, refunds]));
			started.start();

			await elapse(clock, 4_800);

			expect({
				swept: store.sweeps.map((sweep) => sweep.topic.name),
				position: server.inspectPosition(charge).kind,
			}).toEqual({ swept: ["refunds"], position: "present" });
		});
	});

	describe("when the topic's entry cannot be read", () => {
		it("reports the failure and sweeps nothing of it", async () => {
			const refused = new Error("refused");
			sweeping.failEntryReadsWith(refused);
			sweeping.sweepOrdersKeptFor(MINUTE_MS);

			await elapse(clock, 4_800);

			expect({ failures: sweeping.failures, sweeps: store.sweeps }).toEqual({
				failures: [{ topic: orders, cause: refused }],
				sweeps: [],
			});
		});
	});
});
