import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Subscription } from "../adapter";
import { type Bytes } from "../index";
import { connectedBroker } from "../test-support/connected-broker";
import { JSON_EVENT_ID, jsonEnvelope } from "../test-support/json-envelope";
import { parkedRecord } from "../test-support/parked-record";
import { RejectingHandler } from "../test-support/rejecting-handler";
import { rejectionOf } from "../test-support/rejection-of";
import { RunningWorkers } from "../test-support/running-workers";
import { sendEmail } from "../test-support/send-email";
import { settlementOf } from "../test-support/settlement-of";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { Worker } from "./worker";

const PARKED = { acked: false, nacked: false, parked: true };

describe(Worker, () => {
	let broker: FakeBroker;
	let clock: FakeClock;
	let probe: FakeProbe;
	let handler: RecordingHandler;
	let workers: RunningWorkers;

	beforeEach(async () => {
		clock = new FakeClock();
		broker = await connectedBroker(new FakeServer(), { clock });
		probe = new FakeProbe();
		handler = new RecordingHandler();
		workers = RunningWorkers.over(broker, { clock, probe });
	});

	afterEach(() => workers.stop());

	it("delays the retry of a failing fresh delivery by the first step of the curve", async () => {
		handler.fail();
		const sub = sendEmail({ handler });
		await workers.running(sub);

		const msg = await broker.deliverFresh(sub, {
			id: "1",
			body: jsonEnvelope({ x: 1 }),
		});

		expect(msg.retryDelayMs).toBe(750);
	});

	it("grows the retry delay of a failing redelivery with its attempt", async () => {
		handler.fail();
		const sub = sendEmail({ handler });
		await workers.running(sub);

		const msg = await broker.redeliver(sub, {
			id: "1",
			body: jsonEnvelope({ x: 1 }),
			count: 3,
		});

		expect(msg.retryDelayMs).toBe(3000);
	});

	it("caps the retry delay at the lease its record governs, not the lease it declared", async () => {
		handler.fail();
		const sub = sendEmail({ handler, leaseMs: 30_000, maxAttempts: 10 });
		const w = await workers.running(sub);
		w.govern({
			terms: new Map([[sub.key(), { leaseMs: 5_000, maxAttempts: 10 }]]),
			topics: new Map(),
		});

		const msg = await broker.redeliver(sub, {
			id: "1",
			body: jsonEnvelope({ x: 1 }),
			count: 6,
		});

		expect(msg.retryDelayMs).toBe(3_750);
	});

	describe("when a delayed nack is refused", () => {
		const refusal = new Error("nack unconfirmed");
		let sub: Subscription;

		beforeEach(async () => {
			sub = sendEmail({
				handler: new RejectingHandler(new Error("retryable failure")),
			});

			broker.failHandBacksWith(refusal);
			await workers.running(sub);
		});

		it("propagates the refusal to the consumer", async () => {
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});

			expect(await rejectionOf(delivering)).toBe(refusal);
		});

		it("attributes the refusal separately from the handler error that triggered it", async () => {
			await rejectionOf(
				broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) }),
			);

			expect({
				failed: probe.failedCalls,
				handBackFailed: probe.handBackFailedCalls,
				handled: probe.handledCalls,
			}).toMatchObject({
				failed: [
					{
						msg: { stage: "handler", handlerInvoked: true },
						error: { message: "retryable failure" },
					},
				],
				handBackFailed: [
					{
						msg: { stage: "nack", handlerInvoked: true },
						error: { message: "nack unconfirmed" },
					},
				],
				handled: [],
			});
		});
	});

	describe("when the handler throws", () => {
		let msg: FakeDeliveredMessage;

		beforeEach(async () => {
			handler.fail();

			const sub = sendEmail({ handler });

			await workers.running(sub);

			msg = await broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({ x: 1 }),
			});
		});

		it("nacks the delivery", () => {
			expect(settlementOf(msg)).toEqual({
				acked: false,
				nacked: true,
				parked: false,
			});
		});

		it("reports a failure instead of a processing", () => {
			expect(probe.failedCalls).toHaveLength(1);
			expect(probe.handledCalls).toHaveLength(0);
		});
	});

	describe("attempt accounting", () => {
		describe("when maxAttempts is 1 and the first attempt fails", () => {
			let body: Bytes;
			let sub: Subscription;
			let dead: FakeDeliveredMessage;

			beforeEach(async () => {
				handler.fail();
				sub = sendEmail({ handler, maxAttempts: 1 });
				await workers.running(sub);
				body = jsonEnvelope({ x: 1 });

				dead = await broker.deliverFresh(sub, { id: "1", body });
			});

			it("runs the handler once", () => {
				expect(handler.events).toHaveLength(1);
			});

			it("parks the event", () => {
				expect(broker.server.parkedBy(sub)).toHaveLength(1);
				expect(parkedRecord(broker, sub)).toEqual(
					expect.objectContaining({
						envelope: expect.objectContaining({ id: JSON_EVENT_ID }),
						body,
					}),
				);
			});

			it("settles the delivery through the park alone", () => {
				expect(settlementOf(dead)).toEqual(PARKED);
			});

			it("reports the parking as exhausted", () => {
				expect(probe.parkedCalls).toMatchObject([{ cause: "exhausted" }]);
			});
		});

		describe("when maxAttempts is 2 and both attempts fail", () => {
			let sub: Subscription;
			let dead: FakeDeliveredMessage;

			beforeEach(async () => {
				const body = jsonEnvelope({ x: 1 });

				handler.fail();
				sub = sendEmail({ handler, maxAttempts: 2 });
				await workers.running(sub);
				await broker.deliverFresh(sub, { id: "1", body });

				dead = await broker.redeliver(sub, { id: "1", body, count: 2 });
			});

			it("runs the handler twice", () => {
				expect(handler.events).toHaveLength(2);
			});

			it("parks the second failure", () => {
				expect(broker.server.parkedBy(sub)).toHaveLength(1);
			});

			it("settles the delivery through the park alone", () => {
				expect(settlementOf(dead)).toEqual(PARKED);
			});
		});

		describe("when the handler recovers on redelivery", () => {
			let sub: Subscription;
			let second: FakeDeliveredMessage;

			beforeEach(async () => {
				const body = jsonEnvelope({ x: 1 });

				sub = sendEmail({ handler, maxAttempts: 3 });
				await workers.running(sub);
				const succeed = handler.fail();
				await broker.deliverFresh(sub, { id: "1", body });
				succeed();

				second = await broker.redeliver(sub, { id: "1", body, count: 2 });
			});

			it("re-attempts the handler", () => {
				expect(handler.events).toHaveLength(2);
			});

			it("acks the redelivery without parking it", () => {
				expect(second.acked).toBe(true);
				expect(broker.server.parkedBy(sub)).toHaveLength(0);
			});
		});

		describe("when maxAttempts is 1", () => {
			it("attempts the handler on a fresh delivery", async () => {
				const sub = sendEmail({ handler, maxAttempts: 1 });
				await workers.running(sub);

				await broker.deliverFresh(sub, {
					id: "1",
					body: jsonEnvelope({ x: 1 }),
				});

				expect(handler.events).toHaveLength(1);
			});

			it("acks a successful fresh delivery without parking it", async () => {
				const sub = sendEmail({ handler, maxAttempts: 1 });
				await workers.running(sub);

				const msg = await broker.deliverFresh(sub, {
					id: "1",
					body: jsonEnvelope({ x: 1 }),
				});

				expect(msg.acked).toBe(true);
				expect(broker.server.parkedBy(sub)).toHaveLength(0);
			});
		});
	});
});
