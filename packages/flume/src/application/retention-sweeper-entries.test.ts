import { beforeEach, describe, expect, it } from "bun:test";

import { Topic } from "../domain/topic";
import { UnsupportedRecordVersionError } from "../domain/unsupported-record-version-error";
import { SweepRefusedError } from "../ports/sweep-refused-error";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { anError } from "../test-support/an-error";
import { drainsWhileHeld } from "../test-support/drains-while-held";
import { elapse } from "../test-support/elapse";
import { jsonBytes } from "../test-support/json-bytes";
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
const SWEEP_DUE_MS = 4_800;
const FIVE_MINUTES_MS = 300_000;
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
		sweeping = new SweepingInstance({ clock, store, server: server.state });
	});

	describe("when a subscription the topic's index lists is retired", () => {
		it("deletes the subscription's position within one period", async () => {
			const charge = ordersSubscription("charge");
			retireKeepingPosition(server, charge);
			sweeping.sweepOrdersKeptFor(MINUTE_MS);

			await elapse(clock, SWEEP_DUE_MS);

			expect(server.state.inspectPosition(charge)).toEqual({
				kind: "absent",
				lost: ["messages"],
			});
		});

		it("still sweeps the topic", async () => {
			retireKeepingPosition(server, ordersSubscription("charge"));
			sweeping.sweepOrdersKeptFor(MINUTE_MS);

			await elapse(clock, SWEEP_DUE_MS);

			expect(store.sweeps.length).toBe(1);
		});

		it("waits for a delete of the position in progress once stopped", async () => {
			const release = sweeping.holdTopologyDeletes();
			retireKeepingPosition(server, ordersSubscription("charge"));
			const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
			await elapse(clock, SWEEP_DUE_MS);

			expect(await drainsWhileHeld(started, release)).toBe(false);
		});

		it("reports no failure of a delete in progress as it stops", async () => {
			const release = sweeping.holdTopologyDeletes();
			retireKeepingPosition(server, ordersSubscription("charge"));
			server.state.failPositionDeletesWith(new Error("connection closed"));
			const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
			await elapse(clock, SWEEP_DUE_MS);

			await drainsWhileHeld(started, release);

			expect(sweeping.failures).toEqual([]);
		});

		describe("when deleting the position fails", () => {
			it("reports the failure and still sweeps the topic", async () => {
				const refused = new Error("refused");
				retireKeepingPosition(server, ordersSubscription("charge"));
				server.state.failPositionDeletesWith(refused);
				sweeping.sweepOrdersKeptFor(MINUTE_MS);

				await elapse(clock, SWEEP_DUE_MS);

				expect({
					failures: sweeping.failures,
					sweeps: store.sweeps.length,
				}).toEqual({
					failures: [{ topic: orders, cause: refused }],
					sweeps: 1,
				});
			});
		});

		describe("when the server denies the right to delete the position", () => {
			let allow: () => void;

			beforeEach(async () => {
				retireKeepingPosition(server, ordersSubscription("charge"));
				allow = server.state.failPositionDeletesWith(
					new TopologyWriteRefusedError("permission"),
				);
				sweeping.sweepOrdersKeptFor(MINUTE_MS);

				await elapse(clock, SWEEP_DUE_MS);
			});

			it("reports the refusal once over several periods", async () => {
				await elapse(clock, SWEEP_DUE_MS);

				expect(sweeping.failures).toEqual([
					{
						topic: orders,
						cause: expect.objectContaining({
							constructor: SweepRefusedError,
							reason: "permission",
							steps: [
								'delete the position of retired subscription "charge" in namespace "billing"',
							],
						}),
					},
				]);
			});

			it("deletes the position once the right is given and the refusal has rested five minutes", async () => {
				allow();

				await elapse(clock, FIVE_MINUTES_MS);

				expect(
					server.state.inspectPosition(ordersSubscription("charge")),
				).toEqual({
					kind: "absent",
					lost: ["messages"],
				});
			});
		});
	});

	describe("when the topic's entry is retired", () => {
		it("deletes the topic and the position and parked messages of each subscription its index lists", async () => {
			const charge = ordersSubscription("charge");
			server.state.createTopic(orders);
			server.state.createPosition(charge, "new");
			server.state.park(charge, Uint8Array.of(1), {
				delivery: "1",
				parkedAtMs: 0,
			});
			recordSubscription(server, charge);
			recordTopic(server, orders, MINUTE_MS);
			retireTopic(server, "orders");
			sweeping.sweepOrdersKeptFor(MINUTE_MS);

			await elapse(clock, SWEEP_DUE_MS);

			expect({
				topic: server.state.inspectTopic(orders),
				position: server.state.inspectPosition(charge),
				parked: server.state.parkedEntries(charge, { limit: 100 }),
			}).toEqual({
				topic: { kind: "absent" },
				position: { kind: "absent", lost: ["messages"] },
				parked: [],
			});
		});

		it("deletes a position created again after the topic was deleted", async () => {
			const charge = ordersSubscription("charge");
			recordSubscription(server, charge);
			recordTopic(server, orders, MINUTE_MS);
			retireTopic(server, "orders");
			sweeping.sweepOrdersKeptFor(MINUTE_MS);
			await elapse(clock, SWEEP_DUE_MS);
			server.state.createTopic(orders);
			server.state.createPosition(charge, "new");

			await elapse(clock, SWEEP_DUE_MS);

			expect(server.state.inspectPosition(charge)).toEqual({
				kind: "absent",
				lost: ["messages"],
			});
		});

		it("sweeps nothing of it", async () => {
			recordTopic(server, orders, MINUTE_MS);
			retireTopic(server, "orders");
			sweeping.sweepOrdersKeptFor(MINUTE_MS);

			await elapse(clock, SWEEP_DUE_MS);

			expect(store.sweeps).toEqual([]);
		});

		describe("when deleting a position fails", () => {
			it("reports the failure and leaves the topic to its next turn", async () => {
				const refused = new Error("refused");
				recordSubscription(server, ordersSubscription("charge"));
				recordTopic(server, orders, MINUTE_MS);
				retireTopic(server, "orders");
				server.state.createTopic(orders);
				server.state.failPositionDeletesWith(refused);
				sweeping.sweepOrdersKeptFor(MINUTE_MS);

				await elapse(clock, SWEEP_DUE_MS);

				expect({
					failures: sweeping.failures,
					topic: server.state.inspectTopic(orders).kind,
				}).toEqual({
					failures: [{ topic: orders, cause: refused }],
					topic: "present",
				});
			});
		});

		describe("when deleting the topic fails", () => {
			it("reports the failure and deletes again next period", async () => {
				const refused = new Error("refused");
				recordTopic(server, orders, MINUTE_MS);
				retireTopic(server, "orders");
				server.state.createTopic(orders);
				server.state.failTopicDeletesWith(refused);
				sweeping.sweepOrdersKeptFor(MINUTE_MS);

				await elapse(clock, SWEEP_DUE_MS);
				await elapse(clock, SWEEP_DUE_MS);

				expect(sweeping.failures).toEqual([
					{ topic: orders, cause: refused },
					{ topic: orders, cause: refused },
				]);
			});
		});

		describe("when the server denies the right to delete the topic", () => {
			let allow: () => void;

			beforeEach(async () => {
				recordTopic(server, orders, MINUTE_MS);
				retireTopic(server, "orders");
				server.state.createTopic(orders);
				allow = server.state.failTopicDeletesWith(
					new TopologyWriteRefusedError("permission"),
				);
				sweeping.sweepOrdersKeptFor(MINUTE_MS);

				await elapse(clock, SWEEP_DUE_MS);
			});

			it("reports the refusal once over several periods", async () => {
				await elapse(clock, SWEEP_DUE_MS);

				expect(sweeping.failures).toEqual([
					{
						topic: orders,
						cause: expect.objectContaining({
							constructor: SweepRefusedError,
							reason: "permission",
							steps: ['delete retired topic "orders"'],
						}),
					},
				]);
			});

			it("deletes the topic once the right is given and the refusal has rested five minutes", async () => {
				allow();

				await elapse(clock, FIVE_MINUTES_MS);

				expect(server.state.inspectTopic(orders)).toEqual({ kind: "absent" });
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
		beforeEach(async () => {
			retireKeepingPosition(server, ordersSubscription("charge"));
			recordTopic(server, orders, MINUTE_MS);
			rewrittenEntry(server, topicAddress("orders"), change);
			const started = sweeping.sweeper(0);
			started.govern(windowSettings(MINUTE_MS, [orders, refunds]));
			started.start();

			await elapse(clock, SWEEP_DUE_MS);
		});

		it("sweeps every topic but that one", () => {
			expect(store.sweeps.map((sweep) => sweep.topic.name)).toEqual([
				"refunds",
			]);
		});

		it("deletes no position the topic's index lists", () => {
			expect(
				server.state.inspectPosition(ordersSubscription("charge")).kind,
			).toBe("present");
		});
	});

	describe("when a reconcile records another age for the topic", () => {
		it("sweeps at the recorded age", async () => {
			sweeping.sweepOrdersKeptFor(MINUTE_MS);
			recordTopic(server, orders, 2 * MINUTE_MS);

			await elapse(clock, SWEEP_DUE_MS);

			expect(store.sweeps.map(({ cutoffServerMs }) => cutoffServerMs)).toEqual([
				clock.now().getTime() +
					SweepingInstance.SERVER_AHEAD_MS -
					2 * MINUTE_MS,
			]);
		});
	});

	describe("when a later release wrote the entry of a subscription the topic's index lists", () => {
		beforeEach(async () => {
			server.state.createEntry(
				{ kind: "subscription", subscription: ordersSubscription("charge") },
				jsonBytes({ version: 2 }),
			);
			sweeping.sweepOrdersKeptFor(MINUTE_MS);

			await elapse(clock, SWEEP_DUE_MS);
		});

		it("reports that it cannot read the entry", () => {
			expect(sweeping.failures).toEqual([
				{
					topic: orders,
					cause: anError(UnsupportedRecordVersionError),
				},
			]);
		});

		it("still sweeps the topic", () => {
			expect(store.sweeps.length).toBe(1);
		});
	});

	describe("when a later release wrote the topic's entry", () => {
		it("reports that it cannot read the entry and sweeps nothing of the topic", async () => {
			server.state.createEntry(
				topicAddress("orders"),
				jsonBytes({ version: 2 }),
			);
			sweeping.sweepOrdersKeptFor(MINUTE_MS);

			await elapse(clock, SWEEP_DUE_MS);

			expect({ failures: sweeping.failures, sweeps: store.sweeps }).toEqual({
				failures: [
					{
						topic: orders,
						cause: anError(UnsupportedRecordVersionError),
					},
				],
				sweeps: [],
			});
		});
	});

	describe("when the entry of a subscription the topic's index lists cannot be read", () => {
		it("reports the failure and sweeps nothing of the topic", async () => {
			const refused = new Error("refused");
			recordSubscription(server, ordersSubscription("charge"));
			sweeping.failEntryReadsOf("subscription", refused);
			sweeping.sweepOrdersKeptFor(MINUTE_MS);

			await elapse(clock, SWEEP_DUE_MS);

			expect({ failures: sweeping.failures, sweeps: store.sweeps }).toEqual({
				failures: [{ topic: orders, cause: refused }],
				sweeps: [],
			});
		});
	});

	describe("when the topic's entry cannot be read", () => {
		it("reports the failure and sweeps nothing of it", async () => {
			const refused = new Error("refused");
			sweeping.failEntryReadsOf("topic", refused);
			sweeping.sweepOrdersKeptFor(MINUTE_MS);

			await elapse(clock, SWEEP_DUE_MS);

			expect({ failures: sweeping.failures, sweeps: store.sweeps }).toEqual({
				failures: [{ topic: orders, cause: refused }],
				sweeps: [],
			});
		});
	});
});
