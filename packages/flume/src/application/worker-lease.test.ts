import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { PermanentFailure } from "../domain/permanent-failure";
import { AbortObeyingHandler } from "../test-support/abort-obeying-handler";
import { anError } from "../test-support/an-error";
import { CapturingConsumer } from "../test-support/capturing-consumer";
import { advanceInSteps } from "../test-support/clock-steps";
import { connectedBroker } from "../test-support/connected-broker";
import { elapse } from "../test-support/elapse";
import { nextTurn, settlesWithinATurn } from "../test-support/event-loop-turn";
import { FailingHandler } from "../test-support/failing-handler";
import { HeldHandler } from "../test-support/held-handler";
import { jsonEnvelope } from "../test-support/json-envelope";
import { RunningWorkers } from "../test-support/running-workers";
import { sendEmail } from "../test-support/send-email";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { DeadlineExceededError } from "./deadline-exceeded-error";
import { Worker } from "./worker";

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

	describe("while a handler runs past its lease", () => {
		let held: HeldHandler;
		let pending: Promise<FakeDeliveredMessage>;
		let delivered: FakeDeliveredMessage;

		beforeEach(async () => {
			held = new HeldHandler();

			const sub = sendEmail({
				leaseMs: 5_000,
				handler: held,
			});
			const consumer = new CapturingConsumer(broker);

			await workers.running(sub, { consumer });
			pending = broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });
			await held.entered;
			delivered = consumer.delivered[0];
		});

		afterEach(async () => {
			held.release();
			await pending;
		});

		it("extends the delivery every third of its lease", async () => {
			clock.advance(1_665);
			const beforeAThird = delivered.extensions;

			await elapse(clock, 1);
			await advanceInSteps(clock, { steps: 11, stepMs: 1_666 });

			expect([beforeAThird, delivered.extensions]).toEqual([0, 12]);
		});

		it("sends no extension while the previous one is unanswered", async () => {
			const answer = delivered.holdExtensionReplies();
			await advanceInSteps(clock, { steps: 3, stepMs: 1_666 });
			const whileUnanswered = delivered.extensions;

			answer();
			await nextTurn();
			await elapse(clock, 1_666);

			expect([whileUnanswered, delivered.extensions]).toEqual([1, 2]);
		});

		it("keeps extending after the broker refuses an extension", async () => {
			delivered.failExtensionsWith(new Error("connection lost"));

			await advanceInSteps(clock, { steps: 2, stepMs: 1_666 });

			expect(delivered.extensions).toBe(2);
		});

		it("reports each refused extension", async () => {
			delivered.failExtensionsWith(new Error("connection lost"));

			await advanceInSteps(clock, { steps: 2, stepMs: 1_666 });

			expect(
				probe.leaseExtensionFailedCalls.map(({ msg, error }) => ({
					stage: msg.stage,
					handlerInvoked: msg.handlerInvoked,
					error,
				})),
			).toEqual([
				{
					stage: "extend",
					handlerInvoked: true,
					error: {
						name: "Error",
						message: "connection lost",
						stack: expect.any(String),
					},
				},
				{
					stage: "extend",
					handlerInvoked: true,
					error: {
						name: "Error",
						message: "connection lost",
						stack: expect.any(String),
					},
				},
			]);
		});

		it("stops extending once the handler returns", async () => {
			await advanceInSteps(clock, { steps: 12, stepMs: 1_666 });
			held.release();
			await pending;

			await advanceInSteps(clock, { steps: 12, stepMs: 1_666 });

			expect(delivered.extensions).toBe(12);
		});

		describe("when another instance claims the delivery", () => {
			beforeEach(async () => {
				clock.advance(1_666);
				delivered.fence();
			});

			it("stops extending it once an extension finds it fenced", async () => {
				await advanceInSteps(clock, { steps: 3, stepMs: 1_666 });

				expect(delivered).toMatchObject({
					extensions: 1,
					fencedExtensions: 1,
				});
			});

			it("still acknowledges it once the handler succeeds", async () => {
				held.release();
				await pending;

				expect(delivered.acked).toBe(true);
			});

			it("reports it handled once the handler succeeds", async () => {
				held.release();
				await pending;

				expect(probe.handledCalls).toHaveLength(1);
			});

			describe("when the handler fails", () => {
				beforeEach(async () => {
					held.fail(new Error("charge declined"));
					await pending;
				});

				it("leaves it unsettled for the new holder", () => {
					expect(delivered).toMatchObject({ acked: false, nacked: false });
				});

				it("reports the handler's failure", () => {
					expect(probe.failedCalls.map(({ error }) => error)).toEqual([
						{
							name: "Error",
							message: "charge declined",
							stack: expect.any(String),
						},
					]);
				});

				it("reports no failed settlement", () => {
					expect(probe.ackFailedCalls).toEqual([]);
					expect(probe.handBackFailedCalls).toEqual([]);
				});
			});

			describe("when the handler fails permanently", () => {
				beforeEach(async () => {
					held.fail(new PermanentFailure("account closed"));
					await pending;
				});

				it("neither parks nor acknowledges it", () => {
					expect(delivered).toMatchObject({ acked: false, parked: undefined });
				});

				it("reports neither a parking nor a failed settlement", () => {
					expect(probe.parkedCalls).toEqual([]);
					expect(probe.parkFailedCalls).toEqual([]);
					expect(probe.ackFailedCalls).toEqual([]);
				});
			});
		});
	});

	describe("while a park waits past its lease", () => {
		let releasePark: () => void;
		let pending: Promise<FakeDeliveredMessage>;
		let delivered: FakeDeliveredMessage;

		beforeEach(async () => {
			const sub = sendEmail({
				leaseMs: 5_000,
				handler: new FailingHandler(new PermanentFailure("account closed")),
			});
			const consumer = new CapturingConsumer(broker);

			await workers.running(sub, { consumer });
			releasePark = broker.holdParks();
			pending = broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });
			await nextTurn();
			delivered = consumer.delivered[0];
		});

		afterEach(async () => {
			releasePark();
			await pending;
		});

		it("extends the delivery every third of its lease", async () => {
			await advanceInSteps(clock, { steps: 3, stepMs: 1_666 });

			expect(delivered.extensions).toBe(3);
		});

		it("reports each refused extension", async () => {
			delivered.failExtensionsWith(new Error("connection lost"));

			await advanceInSteps(clock, { steps: 2, stepMs: 1_666 });

			expect(
				probe.leaseExtensionFailedCalls.map(({ msg, error }) => ({
					stage: msg.stage,
					handlerInvoked: msg.handlerInvoked,
					error,
				})),
			).toEqual([
				{
					stage: "extend",
					handlerInvoked: true,
					error: {
						name: "Error",
						message: "connection lost",
						stack: expect.any(String),
					},
				},
				{
					stage: "extend",
					handlerInvoked: true,
					error: {
						name: "Error",
						message: "connection lost",
						stack: expect.any(String),
					},
				},
			]);
		});

		it("stops extending once the park ends", async () => {
			await advanceInSteps(clock, { steps: 3, stepMs: 1_666 });
			releasePark();
			await pending;

			await advanceInSteps(clock, { steps: 3, stepMs: 1_666 });

			expect(delivered.extensions).toBe(3);
		});
	});

	describe("when a handler runs past its deadline", () => {
		let held: HeldHandler;
		let signal: AbortSignal;
		let pending: Promise<FakeDeliveredMessage>;
		let delivered: FakeDeliveredMessage;

		beforeEach(async () => {
			held = new HeldHandler();

			const sub = sendEmail({
				leaseMs: 5_000,
				handlerDeadlineMs: 10_000,
				handler: held,
			});
			const consumer = new CapturingConsumer(broker);

			await workers.running(sub, { consumer });
			pending = broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });
			signal = await held.entered;
			delivered = consumer.delivered[0];
		});

		afterEach(async () => {
			held.release();
			await pending;
		});

		it("aborts the handler's signal with the deadline error at the deadline", () => {
			clock.advance(9_999);
			const before = signal.aborted;

			clock.advance(1);

			expect(before).toBe(false);
			expect(signal.reason).toEqual(
				anError(DeadlineExceededError, {
					operation: "handler",
					deadlineMs: 10_000,
				}),
			);
		});

		it("stops extending the delivery at the deadline", async () => {
			await advanceInSteps(clock, { steps: 6, stepMs: 1_666 });
			clock.advance(4);
			const atDeadline = delivered.extensions;

			await advanceInSteps(clock, { steps: 12, stepMs: 1_666 });

			expect([atDeadline, delivered.extensions]).toEqual([6, 6]);
		});

		it("leaves the delivery unsettled while the handler keeps running", async () => {
			clock.advance(10_000);

			expect(await settlesWithinATurn(pending)).toBe(false);
			expect(delivered).toMatchObject({ acked: false, nacked: false });
		});

		it("hands the delivery back once the handler returns", async () => {
			clock.advance(10_000);
			held.release();

			await pending;

			expect(delivered).toMatchObject({ acked: false, nacked: true });
		});

		it("reports the deadline as the handler's failure once it returns", async () => {
			clock.advance(10_000);
			held.release();

			await pending;

			expect(probe.failedCalls).toEqual([
				expect.objectContaining({
					msg: expect.objectContaining({ stage: "handler" }),
					error: expect.objectContaining({ name: "DeadlineExceededError" }),
				}),
			]);
		});
	});

	it("leaves no timer waiting once a handler returns", async () => {
		const sub = sendEmail({ handler });
		await workers.running(sub);
		const before = clock.pendingTimers;

		await broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });

		expect(clock.pendingTimers).toBe(before);
	});

	describe("when a handler rejects on its aborted signal", () => {
		let pending: Promise<FakeDeliveredMessage>;

		beforeEach(async () => {
			const sub = sendEmail({
				handlerDeadlineMs: 10_000,
				handler: new AbortObeyingHandler(),
			});

			await workers.running(sub);
			pending = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});

			clock.advance(10_000);
		});

		it("hands the delivery back", async () => {
			expect((await pending).nacked).toBe(true);
		});

		it("reports the deadline as its failure", async () => {
			await pending;

			expect(probe.failedCalls.map((call) => call.error.name)).toEqual([
				"DeadlineExceededError",
			]);
		});
	});
});
