import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import { SystemClock, Topic } from "@joaofnds/flume";
import { atMost, pollUntil, rejectionOf } from "@joaofnds/flume-test-support";
import { FakeClock } from "@joaofnds/flume/testing";

import { LOSS_RETRY_DELAY_MS } from "../src/gap-record-store";
import { LossRecordContendedError } from "../src/loss-record-contended-error";
import { lossRecordSubject } from "../src/nats-names";
import { NatsRetentionSweep } from "../src/nats-retention-sweep";
import { alwaysWrittenFirstByAnother } from "./support/always-written-first-by-another";
import { createRecordStream } from "./support/create-record-stream";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { maybeExpiredOf } from "./support/maybe-expired-of";
import { maybeTotalsOf } from "./support/maybe-totals-of";
import { NOTHING } from "./support/nothing-lost";
import { retentionSweepOver } from "./support/retention-sweep-over";
import { SweptSubscription } from "./support/swept-subscription";
import { SweptTopic } from "./support/swept-topic";
import { topicSweep } from "./support/topic-sweep";
import { writtenFirstByAnother } from "./support/written-first-by-another";

const systemClock = new SystemClock();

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

	describe("when a subscription loses messages or its parking outside flume", () => {
		it("adds a gap of unknown size to the subscription's totals for each loss of its messages", async () => {
			await retention.recordLoss(charge.address, "messages");
			await retention.recordLoss(charge.address, "messages");

			expect(await maybeTotalsOf(retention, charge.address)).toEqual({
				...NOTHING,
				unknown: 2,
			});
		});

		it("adds an unknown count to the subscription's expired parked messages for each loss of its parking", async () => {
			await retention.recordLoss(charge.address, "parking");

			expect(await maybeExpiredOf(retention, charge.address)).toEqual({
				expired: 0,
				unknown: 1,
			});
		});

		it("keeps the losses beside the counts of a sweep", async () => {
			const cutoffServerMs = await orders.store();
			await charge.consume({ read: 0, acknowledged: [] });
			await retention.sweep(topicSweep(topic, cutoffServerMs));

			await retention.recordLoss(charge.address, "messages");

			expect(await maybeTotalsOf(retention, charge.address)).toEqual({
				...NOTHING,
				neverDelivered: atMost(3),
				unknown: 1,
			});
		});

		it("sweeps the topic as if no loss had been recorded", async () => {
			const cutoffServerMs = await orders.store();
			await retention.recordLoss(charge.address, "messages");

			await retention.sweep(topicSweep(topic, cutoffServerMs));

			expect(await orders.remaining()).toEqual([4, 5]);
		});

		describe("when several are recorded at once", () => {
			it("counts every loss", async () => {
				await Promise.all(
					Array.from({ length: 5 }, () =>
						retention.recordLoss(charge.address, "messages"),
					),
				);

				expect(await maybeTotalsOf(retention, charge.address)).toEqual({
					...NOTHING,
					unknown: 5,
				});
			});
		});

		describe("when another instance wrote the record first", () => {
			it("waits before it writes a loss again", async () => {
				const clock = new FakeClock();
				const beaten = retentionSweepOver(
					inspector.replacing({
						client: writtenFirstByAnother(
							inspector.client,
							lossRecordSubject(topic),
							{},
						),
					}),
					clock,
				);

				const recorded = beaten.recordLoss(charge.address, "messages");
				await pollUntil(
					"the loss waits",
					() => clock.pendingTimers === 1,
					2_000,
					systemClock,
				);
				const beforeTheWait = await maybeTotalsOf(retention, charge.address);
				clock.advance(2 * LOSS_RETRY_DELAY_MS);
				await recorded;

				expect({
					beforeTheWait,
					afterIt: await maybeTotalsOf(retention, charge.address),
				}).toEqual({
					beforeTheWait: undefined,
					afterIt: { ...NOTHING, unknown: 1 },
				});
			});
		});

		describe("when another instance writes the record first every time", () => {
			it("gives up without counting the loss", async () => {
				const contended = retentionSweepOver(
					inspector.replacing({
						client: alwaysWrittenFirstByAnother(
							inspector.client,
							lossRecordSubject(topic),
						),
					}),
					systemClock,
				);

				const failure = await rejectionOf(
					contended.recordLoss(charge.address, "messages"),
				);

				expect({
					failure,
					totals: await maybeTotalsOf(retention, charge.address),
				}).toEqual({
					failure: new LossRecordContendedError(lossRecordSubject(topic)),
					totals: undefined,
				});
			});
		});
	});
});
