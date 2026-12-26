import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import { SystemClock, Topic } from "@joaofnds/flume";
import { atMost, rejectionOf } from "@joaofnds/flume-test-support";
import { SweptGap } from "@joaofnds/flume/adapter";
import { PurgeOpts } from "@nats-io/jetstream";

import { GapRecordInvalidError } from "../src/gap-record-invalid-error";
import { gapRecordSubject } from "../src/nats-names";
import { NatsRetentionSweep } from "../src/nats-retention-sweep";
import { createRecordStream } from "./support/create-record-stream";
import { disconnectedAfter } from "./support/disconnected-after";
import { dyingAtItsPurge } from "./support/dying-at-its-purge";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { NOTHING } from "./support/nothing-lost";
import { RecordedGaps } from "./support/recorded-gaps";
import { recordingPurges } from "./support/recording-purges";
import { retentionSweepOver } from "./support/retention-sweep-over";
import { SweptSubscription } from "./support/swept-subscription";
import { STORED, SweptTopic } from "./support/swept-topic";
import {
	LIVE_INTENT_MS,
	PERIOD_MS,
	SHORT_PERIOD_MS,
	topicSweep,
} from "./support/topic-sweep";
import { writtenFirstByAnother } from "./support/written-first-by-another";

const systemClock = new SystemClock();
const NO_LOSS = { neverDelivered: 0, removedWhilePending: 0, unknown: 0 };

describe(NatsRetentionSweep, () => {
	let inspector: JetStreamInspector;
	let retention: NatsRetentionSweep;
	let topic: Topic;
	let orders: SweptTopic;
	let gaps: RecordedGaps;
	let charge: SweptSubscription;

	beforeAll(async () => {
		inspector = await JetStreamInspector.connect();
		retention = retentionSweepOver(inspector, systemClock);
		await createRecordStream(inspector);
	});

	afterAll(() => inspector.close());

	beforeEach(() => {
		orders = new SweptTopic(inspector);
		topic = orders.topic;
		gaps = new RecordedGaps(inspector, topic);
		charge = new SweptSubscription(inspector, orders, "charge");
	});

	describe("when an earlier sweep died between recording its intent and its purge", () => {
		it("completes that sweep's purge and count once twice the period has passed", async () => {
			const cutoffServerMs = await orders.store();
			await charge.consume({ read: 0, acknowledged: [] });
			await rejectionOf(
				dyingAtItsPurge(inspector).sweep(topicSweep(topic, cutoffServerMs)),
			);
			await gaps.untilOlderThan(LIVE_INTENT_MS);
			const purges: (PurgeOpts | undefined)[] = [];

			await recordingPurges(inspector, purges).sweep(
				topicSweep(topic, await orders.storedAt(STORED), {
					periodMs: SHORT_PERIOD_MS,
				}),
			);

			expect({
				remaining: await orders.remaining(),
				purges,
				gaps: await retention.gaps(topic),
			}).toEqual({
				remaining: [5],
				purges: [{ seq: 4 }, { seq: 5 }],
				gaps: [
					{
						subscription: expect.objectContaining({ name: "charge" }),
						totals: { ...NOTHING, neverDelivered: atMost(4) },
						parked: { expired: 0, unknown: 0 },
					},
				],
			});
		});

		it("reports the counts of that sweep once it completes them, then its own", async () => {
			const cutoffServerMs = await orders.store();
			await charge.consume({ read: 0, acknowledged: [] });
			await rejectionOf(
				dyingAtItsPurge(inspector).sweep(topicSweep(topic, cutoffServerMs)),
			);
			await gaps.untilOlderThan(LIVE_INTENT_MS);
			const counted: SweptGap[] = [];

			await retention.sweep(
				topicSweep(topic, await orders.storedAt(STORED), {
					periodMs: SHORT_PERIOD_MS,
					counted: (gap) => counted.push(gap),
				}),
			);

			expect(counted).toEqual([
				{
					subscription: charge.address,
					cause: "never-delivered",
					...atMost(3),
				},
				{
					subscription: charge.address,
					cause: "never-delivered",
					...atMost(1),
				},
			]);
		});

		it("completes that sweep's purge in steps of at most 10,000 messages", async () => {
			const cutoffServerMs = await orders.storeBacklog(25_000);
			await rejectionOf(
				dyingAtItsPurge(inspector).sweep(topicSweep(topic, cutoffServerMs)),
			);
			await gaps.untilOlderThan(LIVE_INTENT_MS);
			await orders.publish(25_001);
			const purges: (PurgeOpts | undefined)[] = [];
			const storedAtMs = await orders.storedAt(25_001);

			await recordingPurges(inspector, purges).sweep(
				topicSweep(topic, storedAtMs + 1, {
					periodMs: SHORT_PERIOD_MS,
				}),
			);

			expect({ remaining: await orders.remaining(), purges }).toEqual({
				remaining: [],
				purges: [
					{ seq: 10_001 },
					{ seq: 20_001 },
					{ seq: 25_001 },
					{ seq: 25_002 },
				],
			});
		});

		it("removes nothing while that sweep may still run", async () => {
			const cutoffServerMs = await orders.store();
			await rejectionOf(
				dyingAtItsPurge(inspector).sweep(topicSweep(topic, cutoffServerMs)),
			);

			await retention.sweep(
				topicSweep(topic, cutoffServerMs, { periodMs: PERIOD_MS }),
			);

			expect(await orders.remaining()).toEqual([1, 2, 3, 4, 5]);
		});

		describe("when the write that completes them fails", () => {
			it("reports none of that sweep's counts", async () => {
				const cutoffServerMs = await orders.store();
				await charge.consume({ read: 0, acknowledged: [] });
				await rejectionOf(
					dyingAtItsPurge(inspector).sweep(topicSweep(topic, cutoffServerMs)),
				);
				await gaps.untilOlderThan(LIVE_INTENT_MS);
				const counted: SweptGap[] = [];
				const disconnected = new Error("the connection is lost");

				const failure = await rejectionOf(
					disconnectedAfter(0, { inspector, failure: disconnected }).sweep(
						topicSweep(topic, cutoffServerMs, {
							periodMs: SHORT_PERIOD_MS,
							counted: (gap) => counted.push(gap),
						}),
					),
				);

				expect({
					failure,
					remaining: await orders.remaining(),
					counted,
				}).toEqual({
					failure: disconnected,
					remaining: [4, 5],
					counted: [],
				});
			});
		});
	});

	describe("when the topic's record names a purge past what the sweep would remove", () => {
		it("removes nothing the sweep's own cutoffs keep, from the topic or a parking", async () => {
			const cutoffServerMs = await orders.store();
			const sequences = await charge.park();
			const parkingCutoffMs = await charge.parkedAt(sequences[3]);
			await gaps.write({
				totals: {},
				parked: {},
				intent: {
					purgeBelow: Number.MAX_SAFE_INTEGER,
					counts: {},
					parkings: { [charge.consumer]: Number.MAX_SAFE_INTEGER },
				},
			});

			await retention.sweep(
				topicSweep(topic, cutoffServerMs, {
					periodMs: 0,
					parkings: [
						{ subscription: charge.address, cutoffServerMs: parkingCutoffMs },
					],
				}),
			);

			expect({
				remaining: await orders.remaining(),
				parked: await charge.stillParked(),
			}).toEqual({ remaining: [4, 5], parked: sequences.slice(3) });
		});
	});

	describe("when it cannot read the topic's record", () => {
		it.each([
			[
				"intent",
				{
					totals: {},
					parked: {},
					intent: { purgeBelow: "everything", counts: {}, parkings: {} },
				},
			],
			[
				"last sweep time",
				{ totals: {}, parked: {}, topicSweptAtMs: "yesterday" },
			],
		])(
			"rejects a record with an unreadable %s, and removes nothing",
			async (_, record) => {
				const cutoffServerMs = await orders.store();
				await gaps.write(record);

				const failure = await rejectionOf(
					retention.sweep(topicSweep(topic, cutoffServerMs, { periodMs: 0 })),
				);

				expect({
					failure,
					remaining: await orders.remaining(),
				}).toEqual({
					failure: new GapRecordInvalidError(gapRecordSubject(topic)),
					remaining: [1, 2, 3, 4, 5],
				});
			},
		);
	});

	describe("when a newer version wrote fields this one does not know to the topic's record", () => {
		let newer: object;

		beforeEach(() => {
			newer = {
				totals: {
					[charge.consumer]: { ...NO_LOSS, neverDelivered: 1, skipped: 2 },
				},
				parked: { [charge.consumer]: { expired: 4, unknown: 0, archived: 3 } },
				compactedAtMs: 7,
			};
		});

		it("keeps them while it adds what it removed", async () => {
			const cutoffServerMs = await orders.store();
			await charge.consume({ read: 0, acknowledged: [] });
			const sequences = await charge.park();
			const parkingCutoffMs = await charge.parkedAt(sequences[3]);
			await gaps.write(newer);

			await retention.sweep(
				topicSweep(topic, cutoffServerMs, {
					periodMs: 0,
					parkings: [
						{ subscription: charge.address, cutoffServerMs: parkingCutoffMs },
					],
				}),
			);

			expect(await gaps.read()).toEqual({
				...newer,
				totals: {
					[charge.consumer]: { ...NO_LOSS, neverDelivered: 4, skipped: 2 },
				},
				parked: { [charge.consumer]: { expired: 7, unknown: 0, archived: 3 } },
			});
		});

		it("keeps them while it completes a dead sweep", async () => {
			await orders.store();
			await gaps.write({
				...newer,
				intent: { purgeBelow: 1, counts: {}, parkings: {} },
			});

			await retention.sweep(topicSweep(topic, 0, { periodMs: 0 }));

			expect(await gaps.read()).toEqual(newer);
		});

		describe("when it finds nothing to remove", () => {
			it("keeps them", async () => {
				await orders.store();
				await gaps.write(newer);

				await retention.sweep(topicSweep(topic, 0, { periodMs: 0 }));

				expect(await gaps.read()).toEqual(newer);
			});
		});
	});

	describe("when another sweep writes the topic's record first", () => {
		it("ends without failing and removes nothing", async () => {
			const cutoffServerMs = await orders.store();
			const raced = retentionSweepOver(
				inspector.replacing({
					client: writtenFirstByAnother(
						inspector.client,
						gapRecordSubject(topic),
						{
							totals: {},
							parked: {},
						},
					),
				}),
				systemClock,
			);

			await raced.sweep(topicSweep(topic, cutoffServerMs));

			expect(await orders.remaining()).toEqual([1, 2, 3, 4, 5]);
		});
	});
});
