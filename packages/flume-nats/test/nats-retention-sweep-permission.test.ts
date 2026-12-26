import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import { SystemClock, SystemRandom, Topic } from "@joaofnds/flume";
import { atMost, rejectionOf } from "@joaofnds/flume-test-support";
import { SweepRefusedError } from "@joaofnds/flume/adapter";
import { FakeClock } from "@joaofnds/flume/testing";
import {
	PermissionViolationError,
	RequestError,
} from "@nats-io/transport-node";

import { topicStreamName } from "../src/nats-names";
import { NatsRetentionSweep } from "../src/nats-retention-sweep";
import { asUser } from "./support/as-user";
import { createRecordStream } from "./support/create-record-stream";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { maybeExpiredOf } from "./support/maybe-expired-of";
import { maybeTotalsOf } from "./support/maybe-totals-of";
import { NOTHING } from "./support/nothing-lost";
import { RecordedGaps } from "./support/recorded-gaps";
import { retentionSweepOver } from "./support/retention-sweep-over";
import { SweptSubscription } from "./support/swept-subscription";
import { STORED, SweptTopic } from "./support/swept-topic";
import { topicSweep } from "./support/topic-sweep";

const systemClock = new SystemClock();
const FIVE_MINUTES_MS = 5 * 60_000;

describe(NatsRetentionSweep, () => {
	let inspector: JetStreamInspector;
	let retention: NatsRetentionSweep;
	let topic: Topic;
	let orders: SweptTopic;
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
		charge = new SweptSubscription(inspector, orders, "charge");
	});

	describe("when its user may not purge the topic", () => {
		let unpermitted: JetStreamInspector;
		let refused: NatsRetentionSweep;

		beforeAll(async () => {
			unpermitted = await JetStreamInspector.connect({
				authenticator: asUser("nopurge"),
			});
			refused = retentionSweepOver(unpermitted, systemClock);
		});

		afterAll(() => unpermitted.close());

		it("refuses the sweep for permission, keeping the server's error, and removes and counts nothing", async () => {
			const cutoffServerMs = await orders.store();
			await charge.consume({ read: 0, acknowledged: [] });

			const refusal = await rejectionOf(
				refused.sweep(topicSweep(topic, cutoffServerMs)),
			);

			expect({
				refusal,
				remaining: await orders.remaining(),
				gaps: await retention.gaps(topic),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
					cause: expect.objectContaining({
						constructor: RequestError,
						cause: expect.any(PermissionViolationError),
					}),
				}),
				remaining: [1, 2, 3, 4, 5],
				gaps: [],
			});
		});

		it("leaves the topic to a sweep that may purge it in the same period", async () => {
			const cutoffServerMs = await orders.store();
			await charge.consume({ read: 0, acknowledged: [] });
			await rejectionOf(refused.sweep(topicSweep(topic, cutoffServerMs)));

			await retention.sweep(topicSweep(topic, cutoffServerMs));

			expect({
				remaining: await orders.remaining(),
				totals: await maybeTotalsOf(retention, charge.address),
			}).toEqual({
				remaining: [4, 5],
				totals: { ...NOTHING, neverDelivered: atMost(3) },
			});
		});
	});

	describe("when its user may not read the topic", () => {
		it("names the sweep of the topic as what the credentials do not allow", async () => {
			await orders.store();
			await using unpermitted = await JetStreamInspector.connect({
				authenticator: asUser("noinfo"),
			});
			const refused = retentionSweepOver(unpermitted, systemClock);

			const refusal = await rejectionOf(refused.sweep(topicSweep(topic, 0)));

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
					steps: [`sweep ${topicStreamName(topic)}`],
				}),
			);
		});
	});

	describe("when its user is given the right to purge the topic", () => {
		it("purges the topic once five minutes have passed since the refusal", async () => {
			const cutoffServerMs = await orders.store();
			await using unpermitted = await JetStreamInspector.connect({
				authenticator: asUser("nopurge"),
			});
			let session = unpermitted;
			const clock = new FakeClock();
			const sweep = new NatsRetentionSweep(() => session, {
				clock,
				random: new SystemRandom(),
			});
			await rejectionOf(sweep.sweep(topicSweep(topic, cutoffServerMs)));
			session = inspector;
			clock.advance(FIVE_MINUTES_MS);

			await sweep.sweep(topicSweep(topic, cutoffServerMs));

			expect(await orders.remaining()).toEqual([4, 5]);
		});
	});

	describe("when its user may purge every stream but one", () => {
		let unpermitted: JetStreamInspector;
		let refused: NatsRetentionSweep;

		beforeAll(async () => {
			unpermitted = await JetStreamInspector.connect({
				authenticator: asUser("nopurgeone"),
			});
			refused = retentionSweepOver(unpermitted, systemClock);
		});

		afterAll(() => unpermitted.close());

		it("expires the parked messages of a topic it may not purge all the same", async () => {
			const orders = new SweptTopic(inspector, new Topic("denied.expire"));
			const charge = new SweptSubscription(inspector, orders, "charge");
			const cutoffServerMs = await orders.store();
			await charge.consume({ read: 0, acknowledged: [] });
			const sequences = await charge.park();
			const parkingCutoffMs = await charge.parkedAt(sequences[3]);

			const refusal = await rejectionOf(
				refused.sweep(
					topicSweep(orders.topic, cutoffServerMs, {
						parkings: [
							{ subscription: charge.address, cutoffServerMs: parkingCutoffMs },
						],
					}),
				),
			);

			expect({
				refusal,
				remaining: await orders.remaining(),
				parked: await charge.stillParked(),
				expired: await maybeExpiredOf(retention, charge.address),
				totals: await maybeTotalsOf(retention, charge.address),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
				}),
				remaining: [1, 2, 3, 4, 5],
				parked: sequences.slice(3),
				expired: { expired: 3, unknown: 0 },
				totals: NOTHING,
			});
		});

		it("leaves the topic to an instance that may purge it in the same period", async () => {
			const orders = new SweptTopic(inspector, new Topic("denied.share"));
			const charge = new SweptSubscription(inspector, orders, "charge");
			const cutoffServerMs = await orders.store();
			const sequences = await charge.park();
			const parkingCutoffMs = await charge.parkedAt(sequences[3]);
			await rejectionOf(
				refused.sweep(
					topicSweep(orders.topic, cutoffServerMs, {
						parkings: [
							{ subscription: charge.address, cutoffServerMs: parkingCutoffMs },
						],
					}),
				),
			);

			await retention.sweep(topicSweep(orders.topic, cutoffServerMs));

			expect(await orders.remaining()).toEqual([4, 5]);
		});

		it("keeps the last purge of the topic recent, so an instance that may purge it does not purge it twice in a period", async () => {
			const orders = new SweptTopic(inspector, new Topic("denied.recent"));
			const charge = new SweptSubscription(inspector, orders, "charge");
			const cutoffServerMs = await orders.store();
			const sequences = await charge.park();
			const parkingCutoffMs = await charge.parkedAt(sequences[3]);
			await retention.sweep(topicSweep(orders.topic, cutoffServerMs));
			await new RecordedGaps(inspector, orders.topic).untilOlderThan(0);
			await rejectionOf(
				refused.sweep(
					topicSweep(orders.topic, cutoffServerMs, {
						periodMs: 0,
						parkings: [
							{ subscription: charge.address, cutoffServerMs: parkingCutoffMs },
						],
					}),
				),
			);
			const storedAtMs = await orders.storedAt(STORED);

			await retention.sweep(topicSweep(orders.topic, storedAtMs + 1));

			expect(await orders.remaining()).toEqual([4, 5]);
		});

		it("reports the refusal once over its later sweeps, and removes nothing", async () => {
			const orders = new SweptTopic(inspector, new Topic("denied.again"));
			const cutoffServerMs = await orders.store();
			await rejectionOf(
				refused.sweep(
					topicSweep(orders.topic, cutoffServerMs, { periodMs: 0 }),
				),
			);

			await refused.sweep(
				topicSweep(orders.topic, cutoffServerMs, { periodMs: 0 }),
			);

			expect(await orders.remaining()).toEqual([1, 2, 3, 4, 5]);
		});

		it("leaves a dead sweep's intent to an instance that may purge the topic", async () => {
			const orders = new SweptTopic(inspector, new Topic("denied.dead"));
			const cutoffServerMs = await orders.store();
			const intent = { purgeBelow: 4, counts: {}, parkings: {} };
			const gaps = new RecordedGaps(inspector, orders.topic);
			await gaps.write({ totals: {}, parked: {}, intent });

			await rejectionOf(
				refused.sweep(
					topicSweep(orders.topic, cutoffServerMs, { periodMs: 0 }),
				),
			);

			const recorded = await gaps.read<{ readonly intent: unknown }>();
			expect({
				remaining: await orders.remaining(),
				intent: recorded.intent,
			}).toEqual({ remaining: [1, 2, 3, 4, 5], intent });
		});

		it("leaves a dead sweep's intent to an instance that may purge the parking", async () => {
			const orders = new SweptTopic(
				inspector,
				new Topic("denied.dead.parking"),
			);
			const charge = new SweptSubscription(inspector, orders, "charge");
			const cutoffServerMs = await orders.store();
			const sequences = await charge.park();
			const parkingCutoffMs = await charge.parkedAt(sequences[3]);
			const intent = {
				purgeBelow: 1,
				counts: {},
				parkings: { [charge.consumer]: sequences[3] },
			};
			const gaps = new RecordedGaps(inspector, orders.topic);
			await gaps.write({ totals: {}, parked: {}, intent });

			await rejectionOf(
				refused.sweep(
					topicSweep(orders.topic, cutoffServerMs, {
						periodMs: 0,
						parkings: [
							{ subscription: charge.address, cutoffServerMs: parkingCutoffMs },
						],
					}),
				),
			);

			const recorded = await gaps.read<{ readonly intent: unknown }>();
			expect({
				parked: await charge.stillParked(),
				intent: recorded.intent,
			}).toEqual({ parked: sequences, intent });
		});

		it("completes a dead sweep that has nothing parked to remove, though it may not purge the parking", async () => {
			const orders = new SweptTopic(inspector, new Topic("denied.dead.empty"));
			const charge = new SweptSubscription(inspector, orders, "charge");
			const cutoffServerMs = await orders.store();
			const sequences = await charge.park();
			const parkingCutoffMs = await charge.parkedAt(sequences[3]);
			await rejectionOf(
				refused.sweep(
					topicSweep(orders.topic, 0, {
						parkings: [
							{ subscription: charge.address, cutoffServerMs: parkingCutoffMs },
						],
					}),
				),
			);
			const gaps = new RecordedGaps(inspector, orders.topic);
			await gaps.write({
				totals: {},
				parked: {},
				intent: { purgeBelow: 4, counts: {}, parkings: {} },
			});

			await refused.sweep(
				topicSweep(orders.topic, cutoffServerMs, { periodMs: 0 }),
			);

			expect({
				remaining: await orders.remaining(),
				record: await gaps.read(),
			}).toEqual({ remaining: [4, 5], record: { totals: {}, parked: {} } });
		});

		it("reports a refused parking purge once, though a sweep in between had only events of the topic to remove", async () => {
			const orders = new SweptTopic(
				inspector,
				new Topic("denied.parking.again"),
			);
			const charge = new SweptSubscription(inspector, orders, "charge");
			const cutoffServerMs = await orders.store();
			const sequences = await charge.park();
			const parkingCutoffMs = await charge.parkedAt(sequences[3]);
			const expiring = topicSweep(orders.topic, 0, {
				periodMs: 0,
				parkings: [
					{ subscription: charge.address, cutoffServerMs: parkingCutoffMs },
				],
			});
			const clock = new FakeClock();
			const sweep = retentionSweepOver(unpermitted, clock);
			await rejectionOf(sweep.sweep(expiring));
			clock.advance(FIVE_MINUTES_MS);
			await sweep.sweep(
				topicSweep(orders.topic, cutoffServerMs, { periodMs: 0 }),
			);

			await sweep.sweep(expiring);

			expect({
				remaining: await orders.remaining(),
				parked: await charge.stillParked(),
			}).toEqual({ remaining: [4, 5], parked: sequences });
		});

		it("purges a topic whose parking it may not purge all the same", async () => {
			const orders = new SweptTopic(inspector, new Topic("denied.parking"));
			const charge = new SweptSubscription(inspector, orders, "charge");
			const cutoffServerMs = await orders.store();
			await charge.consume({ read: 0, acknowledged: [] });
			const sequences = await charge.park();
			const parkingCutoffMs = await charge.parkedAt(sequences[3]);

			const refusal = await rejectionOf(
				refused.sweep(
					topicSweep(orders.topic, cutoffServerMs, {
						parkings: [
							{ subscription: charge.address, cutoffServerMs: parkingCutoffMs },
						],
					}),
				),
			);

			expect({
				refusal,
				remaining: await orders.remaining(),
				parked: await charge.stillParked(),
				totals: await maybeTotalsOf(retention, charge.address),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
				}),
				remaining: [4, 5],
				parked: sequences,
				totals: { ...NOTHING, neverDelivered: atMost(3) },
			});
		});
	});
});
