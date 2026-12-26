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
import { ParkedExpiry } from "@joaofnds/flume/adapter";
import { PurgeOpts } from "@nats-io/jetstream";

import { parkingStreamName, topicStreamName } from "../src/nats-names";
import { NatsRetentionSweep } from "../src/nats-retention-sweep";
import { createRecordStream } from "./support/create-record-stream";
import { disconnectedAfter } from "./support/disconnected-after";
import { dyingAtItsPurge } from "./support/dying-at-its-purge";
import { interruptedAtPurgeOf } from "./support/interrupted-at-purge-of";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { maybeExpiredOf } from "./support/maybe-expired-of";
import { NOTHING } from "./support/nothing-lost";
import { RecordedGaps } from "./support/recorded-gaps";
import { recordingPurges } from "./support/recording-purges";
import { retentionSweepOver } from "./support/retention-sweep-over";
import { SweptSubscription } from "./support/swept-subscription";
import { SweptTopic } from "./support/swept-topic";
import {
	LIVE_INTENT_MS,
	RECENT_FINISH_MS,
	SHORT_PERIOD_MS,
	topicSweep,
} from "./support/topic-sweep";
import { withStreamCalls } from "./support/with-stream-calls";

const systemClock = new SystemClock();

describe(NatsRetentionSweep, () => {
	let inspector: JetStreamInspector;
	let retention: NatsRetentionSweep;
	let topic: Topic;
	let orders: SweptTopic;
	let gaps: RecordedGaps;
	let charge: SweptSubscription;
	let audit: SweptSubscription;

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
		audit = new SweptSubscription(inspector, orders, "audit");
	});

	describe("when a subscription's parking holds messages past its parking age", () => {
		it("purges each parked message stored before the parking's cutoff", async () => {
			await orders.store();
			const sequences = await charge.park();
			const cutoffServerMs = await charge.parkedAt(sequences[3]);

			await retention.sweep(
				topicSweep(topic, 0, {
					parkings: [{ subscription: charge.address, cutoffServerMs }],
				}),
			);

			expect(await charge.stillParked()).toEqual(sequences.slice(3));
		});

		it("adds what it purged to the subscription's expired parked messages and reports it once the write lands", async () => {
			await orders.store();
			const sequences = await charge.park();
			const cutoffServerMs = await charge.parkedAt(sequences[3]);
			const expired: ParkedExpiry[] = [];

			await retention.sweep(
				topicSweep(topic, 0, {
					parkings: [{ subscription: charge.address, cutoffServerMs }],
					expired: (expiry) => expired.push(expiry),
				}),
			);

			expect({ gaps: await retention.gaps(topic), expired }).toEqual({
				gaps: [
					{
						subscription: charge.address,
						totals: NOTHING,
						parked: { expired: 3, unknown: 0 },
					},
				],
				expired: [{ subscription: charge.address, count: 3, bound: "exact" }],
			});
		});

		it("purges each subscription's parking at its own cutoff", async () => {
			await orders.store();
			const charged = await charge.park();
			const audited = await audit.park();

			await retention.sweep(
				topicSweep(topic, 0, {
					parkings: [
						{
							subscription: charge.address,
							cutoffServerMs: await charge.parkedAt(charged[1]),
						},
						{
							subscription: audit.address,
							cutoffServerMs: await audit.parkedAt(audited[4]),
						},
					],
				}),
			);

			expect({
				charge: await charge.stillParked(),
				audit: await audit.stillParked(),
				gaps: {
					charge: await maybeExpiredOf(retention, charge.address),
					audit: await maybeExpiredOf(retention, audit.address),
				},
			}).toEqual({
				charge: charged.slice(1),
				audit: audited.slice(4),
				gaps: {
					charge: { expired: 1, unknown: 0 },
					audit: { expired: 4, unknown: 0 },
				},
			});
		});

		it("keeps the gap totals and the expired parked messages of every sweep", async () => {
			const topicCutoffMs = await orders.store();
			await charge.consume({ read: 0, acknowledged: [] });
			const sequences = await charge.park();
			await retention.sweep(
				topicSweep(topic, 0, {
					parkings: [
						{
							subscription: charge.address,
							cutoffServerMs: await charge.parkedAt(sequences[1]),
						},
					],
				}),
			);

			await gaps.untilOlderThan(RECENT_FINISH_MS);
			await retention.sweep(
				topicSweep(topic, topicCutoffMs, {
					periodMs: SHORT_PERIOD_MS,
					parkings: [
						{
							subscription: charge.address,
							cutoffServerMs: await charge.parkedAt(sequences[3]),
						},
					],
				}),
			);
			await gaps.untilOlderThan(RECENT_FINISH_MS);
			await retention.sweep(
				topicSweep(topic, topicCutoffMs, { periodMs: SHORT_PERIOD_MS }),
			);

			expect(await retention.gaps(topic)).toEqual([
				{
					subscription: charge.address,
					totals: { ...NOTHING, neverDelivered: atMost(3) },
					parked: { expired: 3, unknown: 0 },
				},
			]);
		});

		it("purges no further subscription's parking once its period has passed, and counts what it purged", async () => {
			await orders.store();
			const charged = await charge.park();
			const audited = await audit.park();
			const cutoffServerMs = await audit.pastLastParked();
			const period = new AbortController();
			const cutShort = interruptedAtPurgeOf(parkingStreamName(topic), {
				inspector,
				interrupt: async () => period.abort(),
			});

			await cutShort.sweep(
				topicSweep(topic, 0, {
					signal: period.signal,
					parkings: [charge, audit].map(({ address }) => ({
						subscription: address,
						cutoffServerMs,
					})),
				}),
			);

			expect({
				charge: await charge.stillParked(),
				audit: await audit.stillParked(),
				expired: await maybeExpiredOf(retention, charge.address),
			}).toEqual({
				charge: [],
				audit: audited,
				expired: { expired: charged.length, unknown: 0 },
			});
		});

		it("records no purge once its period has passed while it looked for what to purge, so the next sweep runs at once", async () => {
			await orders.store();
			const sequences = await charge.park();
			const parkings = [
				{
					subscription: charge.address,
					cutoffServerMs: await charge.pastLastParked(),
				},
			];
			const period = new AbortController();
			const cutShort = retentionSweepOver(
				inspector.replacing({
					manager: withStreamCalls(inspector.manager, {
						info: (stream, options) => {
							period.abort();
							return inspector.manager.streams.info(stream, options);
						},
					}),
				}),
				systemClock,
			);
			await cutShort.sweep(
				topicSweep(topic, 0, { signal: period.signal, parkings }),
			);
			const parkedByThen = await charge.stillParked();

			await retention.sweep(topicSweep(topic, 0, { parkings }));

			expect({
				parkedByThen,
				parked: await charge.stillParked(),
			}).toEqual({ parkedByThen: sequences, parked: [] });
		});

		describe("when the topic's stream was deleted outside flume", () => {
			it("purges each parked message stored before the parking's cutoff and counts it expired", async () => {
				await orders.store();
				const sequences = await charge.park();
				const cutoffServerMs = await charge.parkedAt(sequences[3]);
				await inspector.manager.streams.delete(topicStreamName(topic));

				await retention.sweep(
					topicSweep(topic, 0, {
						parkings: [{ subscription: charge.address, cutoffServerMs }],
					}),
				);

				expect({
					parked: await charge.stillParked(),
					expired: await maybeExpiredOf(retention, charge.address),
				}).toEqual({
					parked: sequences.slice(3),
					expired: { expired: 3, unknown: 0 },
				});
			});
		});

		describe("when its period has passed before it starts", () => {
			it("removes nothing from the parking", async () => {
				await orders.store();
				const sequences = await charge.park();
				const ended = new AbortController();
				ended.abort();

				await retention.sweep(
					topicSweep(topic, 0, {
						signal: ended.signal,
						parkings: [
							{
								subscription: charge.address,
								cutoffServerMs: await charge.pastLastParked(),
							},
						],
					}),
				);

				expect(await charge.stillParked()).toEqual(sequences);
			});
		});
	});

	describe("when a subscription's parking holds nothing past its parking age", () => {
		it("purges nothing from it", async () => {
			await orders.store();
			const sequences = await charge.park();
			const cutoffServerMs = await charge.parkedAt(sequences[3]);
			const purges: (PurgeOpts | undefined)[] = [];

			await recordingPurges(inspector, purges).sweep(
				topicSweep(topic, 0, {
					parkings: [
						{ subscription: charge.address, cutoffServerMs },
						{ subscription: audit.address, cutoffServerMs },
					],
				}),
			);

			expect(purges.flatMap((purge) => purge?.filter ?? [])).toEqual([
				charge.parkingSubject,
			]);
		});

		it("sweeps a subscription with no parking without failing", async () => {
			await orders.store();

			await retention.sweep(
				topicSweep(topic, 0, {
					parkings: [
						{
							subscription: charge.address,
							cutoffServerMs: systemClock.now().getTime(),
						},
					],
				}),
			);

			expect(await retention.gaps(topic)).toEqual([]);
		});
	});

	describe("when an earlier sweep died between recording a parking purge and its count", () => {
		it("completes that purge and records an unknown number of expired parked messages once twice the period has passed", async () => {
			await orders.store();
			const sequences = await charge.park();
			const cutoffServerMs = await charge.parkedAt(sequences[3]);
			const died = dyingAtItsPurge(inspector);
			await rejectionOf(
				died.sweep(
					topicSweep(topic, 0, {
						parkings: [{ subscription: charge.address, cutoffServerMs }],
					}),
				),
			);
			await gaps.untilOlderThan(LIVE_INTENT_MS);
			const expired: ParkedExpiry[] = [];

			await retention.sweep(
				topicSweep(topic, 0, {
					periodMs: SHORT_PERIOD_MS,
					parkings: [{ subscription: charge.address, cutoffServerMs }],
					expired: (expiry) => expired.push(expiry),
				}),
			);

			expect({
				parked: await charge.stillParked(),
				gaps: await retention.gaps(topic),
				expired,
			}).toEqual({
				parked: sequences.slice(3),
				gaps: [
					{
						subscription: charge.address,
						totals: NOTHING,
						parked: { expired: 0, unknown: 1 },
					},
				],
				expired: [{ subscription: charge.address, count: 1, bound: "unknown" }],
			});
		});

		describe("and the topic's stream was then deleted outside flume", () => {
			it("completes that parking purge all the same", async () => {
				await orders.store();
				const sequences = await charge.park();
				const cutoffServerMs = await charge.parkedAt(sequences[3]);
				const died = dyingAtItsPurge(inspector);
				await rejectionOf(
					died.sweep(
						topicSweep(topic, 0, {
							parkings: [{ subscription: charge.address, cutoffServerMs }],
						}),
					),
				);
				await inspector.manager.streams.delete(topicStreamName(topic));
				await gaps.untilOlderThan(LIVE_INTENT_MS);

				await retention.sweep(
					topicSweep(topic, 0, {
						periodMs: SHORT_PERIOD_MS,
						parkings: [{ subscription: charge.address, cutoffServerMs }],
					}),
				);

				expect({
					parked: await charge.stillParked(),
					expired: await maybeExpiredOf(retention, charge.address),
				}).toEqual({
					parked: sequences.slice(3),
					expired: { expired: 0, unknown: 1 },
				});
			});

			it("keeps an event emitted while it completes that purge once the topic is created again", async () => {
				await orders.store();
				const sequences = await charge.park();
				const cutoffServerMs = await charge.parkedAt(sequences[3]);
				const parkings = [{ subscription: charge.address, cutoffServerMs }];
				await inspector.manager.streams.delete(orders.stream);
				await rejectionOf(
					dyingAtItsPurge(inspector).sweep(topicSweep(topic, 0, { parkings })),
				);
				await orders.create();
				await gaps.untilOlderThan(LIVE_INTENT_MS);
				const completing = interruptedAtPurgeOf(parkingStreamName(topic), {
					inspector,
					interrupt: () => orders.publish(1),
				});

				await completing.sweep(
					topicSweep(topic, 0, { periodMs: SHORT_PERIOD_MS, parkings }),
				);

				expect(await orders.remaining()).toEqual([1]);
			});
		});

		describe("when the write that completes that purge fails", () => {
			it("reports no expired parked messages", async () => {
				await orders.store();
				const sequences = await charge.park();
				const cutoffServerMs = await charge.parkedAt(sequences[3]);
				const parkings = [{ subscription: charge.address, cutoffServerMs }];
				const died = dyingAtItsPurge(inspector);
				await rejectionOf(died.sweep(topicSweep(topic, 0, { parkings })));
				await gaps.untilOlderThan(LIVE_INTENT_MS);
				const expired: ParkedExpiry[] = [];
				const disconnected = new Error("the connection is lost");

				const failure = await rejectionOf(
					disconnectedAfter(0, { inspector, failure: disconnected }).sweep(
						topicSweep(topic, 0, {
							periodMs: SHORT_PERIOD_MS,
							parkings,
							expired: (expiry) => expired.push(expiry),
						}),
					),
				);

				expect({
					failure,
					parked: await charge.stillParked(),
					expired,
				}).toEqual({
					failure: disconnected,
					parked: sequences.slice(3),
					expired: [],
				});
			});
		});
	});

	describe("when the write of their count fails", () => {
		it("reports no expired parked messages", async () => {
			await orders.store();
			const sequences = await charge.park();
			const cutoffServerMs = await charge.parkedAt(sequences[3]);
			const expired: ParkedExpiry[] = [];
			const disconnected = new Error("the connection is lost");

			const failure = await rejectionOf(
				disconnectedAfter(1, { inspector, failure: disconnected }).sweep(
					topicSweep(topic, 0, {
						parkings: [{ subscription: charge.address, cutoffServerMs }],
						expired: (expiry) => expired.push(expiry),
					}),
				),
			);

			expect({
				failure,
				parked: await charge.stillParked(),
				expired,
			}).toEqual({
				failure: disconnected,
				parked: sequences.slice(3),
				expired: [],
			});
		});
	});
});
