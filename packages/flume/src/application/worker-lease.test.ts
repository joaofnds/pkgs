import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { PermanentFailure } from "../domain/permanent-failure";
import { AbortObeyingHandler } from "../test-support/abort-obeying-handler";
import { anError } from "../test-support/an-error";
import { advanceInSteps } from "../test-support/clock-steps";
import { connectedBroker } from "../test-support/connected-broker";
import { elapse } from "../test-support/elapse";
import { HeldHandler } from "../test-support/held-handler";
import { jsonEnvelope } from "../test-support/json-envelope";
import { nextTurn } from "../test-support/next-turn";
import { observedFailure } from "../test-support/observed-failure";
import { RejectingHandler } from "../test-support/rejecting-handler";
import { RunningWorkers } from "../test-support/running-workers";
import { sendEmail } from "../test-support/send-email";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { DeadlineExceededError } from "./deadline-exceeded-error";
import { Worker } from "./worker";

const LEASE_MS = 5_000;
const THIRD_OF_LEASE_MS = 1_666;
const HANDLER_DEADLINE_MS = 10_000;
const REFUSED_EXTENSION = {
	msg: { stage: "extend", handlerInvoked: true },
	error: observedFailure({ name: "Error", message: "connection lost" }),
};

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

	it("leaves no timer waiting once a handler returns", async () => {
		const sub = sendEmail({ handler });
		await workers.running(sub);
		const before = clock.pendingTimers;

		await broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });

		expect(clock.pendingTimers).toBe(before);
	});

	describe("while a handler runs past its lease", () => {
		let held: HeldHandler;
		let pending: Promise<FakeDeliveredMessage>;
		let delivered: FakeDeliveredMessage;

		beforeEach(async () => {
			held = new HeldHandler();

			const sub = sendEmail({
				leaseMs: LEASE_MS,
				handler: held,
			});
			await workers.running(sub);
			pending = broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });
			await held.entered;
			delivered = broker.deliveries[0];
		});

		afterEach(async () => {
			held.release();
			await pending;
		});

		it("extends the delivery every third of its lease", async () => {
			clock.advance(THIRD_OF_LEASE_MS - 1);
			const beforeAThird = delivered.extensions;

			await elapse(clock, 1);
			await advanceInSteps(clock, { steps: 11, stepMs: THIRD_OF_LEASE_MS });

			expect([beforeAThird, delivered.extensions]).toEqual([0, 12]);
		});

		it("sends no extension while the previous one is unanswered", async () => {
			const answer = delivered.holdExtensions();
			await advanceInSteps(clock, { steps: 3, stepMs: THIRD_OF_LEASE_MS });
			const whileUnanswered = delivered.extensions;

			answer();
			await nextTurn();
			await elapse(clock, THIRD_OF_LEASE_MS);

			expect([whileUnanswered, delivered.extensions]).toEqual([1, 2]);
		});

		it("keeps extending after the broker refuses an extension", async () => {
			delivered.failExtensionsWith(new Error("connection lost"));

			await advanceInSteps(clock, { steps: 2, stepMs: THIRD_OF_LEASE_MS });

			expect(delivered.extensions).toBe(2);
		});

		it("reports each refused extension", async () => {
			delivered.failExtensionsWith(new Error("connection lost"));

			await advanceInSteps(clock, { steps: 2, stepMs: THIRD_OF_LEASE_MS });

			expect(probe.leaseExtensionFailedCalls).toMatchObject([
				REFUSED_EXTENSION,
				REFUSED_EXTENSION,
			]);
		});

		it("stops extending once the handler returns", async () => {
			await advanceInSteps(clock, { steps: 12, stepMs: THIRD_OF_LEASE_MS });
			held.release();
			await pending;

			await advanceInSteps(clock, { steps: 12, stepMs: THIRD_OF_LEASE_MS });

			expect(delivered.extensions).toBe(12);
		});

		describe("when another instance claims the delivery", () => {
			beforeEach(async () => {
				clock.advance(THIRD_OF_LEASE_MS);
				delivered.fence();
			});

			it("stops extending it once an extension finds it fenced", async () => {
				await advanceInSteps(clock, { steps: 3, stepMs: THIRD_OF_LEASE_MS });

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
							...observedFailure({ name: "Error", message: "charge declined" }),
							handlerDurationMs: THIRD_OF_LEASE_MS,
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
					expect({
						parked: probe.parkedCalls,
						parkFailed: probe.parkFailedCalls,
						ackFailed: probe.ackFailedCalls,
					}).toEqual({ parked: [], parkFailed: [], ackFailed: [] });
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
				leaseMs: LEASE_MS,
				handler: new RejectingHandler(new PermanentFailure("account closed")),
			});
			await workers.running(sub);
			releasePark = broker.holdParks();
			pending = broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });
			await nextTurn();
			delivered = broker.deliveries[0];
		});

		afterEach(async () => {
			releasePark();
			await pending;
		});

		it("extends the delivery every third of its lease", async () => {
			await advanceInSteps(clock, { steps: 3, stepMs: THIRD_OF_LEASE_MS });

			expect(delivered.extensions).toBe(3);
		});

		it("reports each refused extension", async () => {
			delivered.failExtensionsWith(new Error("connection lost"));

			await advanceInSteps(clock, { steps: 2, stepMs: THIRD_OF_LEASE_MS });

			expect(probe.leaseExtensionFailedCalls).toMatchObject([
				REFUSED_EXTENSION,
				REFUSED_EXTENSION,
			]);
		});

		it("stops extending once the park ends", async () => {
			await advanceInSteps(clock, { steps: 3, stepMs: THIRD_OF_LEASE_MS });
			releasePark();
			await pending;

			await advanceInSteps(clock, { steps: 3, stepMs: THIRD_OF_LEASE_MS });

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
				leaseMs: LEASE_MS,
				handlerDeadlineMs: HANDLER_DEADLINE_MS,
				handler: held,
			});
			await workers.running(sub);
			pending = broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });
			signal = await held.entered;
			delivered = broker.deliveries[0];
		});

		afterEach(async () => {
			held.release();
			await pending;
		});

		it("aborts the handler's signal with the deadline error at the deadline", () => {
			clock.advance(HANDLER_DEADLINE_MS - 1);
			const before = signal.aborted;

			clock.advance(1);

			expect(before).toBe(false);
			expect(signal.reason).toEqual(
				anError(DeadlineExceededError, {
					operation: "handler",
					deadlineMs: HANDLER_DEADLINE_MS,
				}),
			);
		});

		it("stops extending the delivery at the deadline", async () => {
			await advanceInSteps(clock, { steps: 6, stepMs: THIRD_OF_LEASE_MS });
			clock.advance(HANDLER_DEADLINE_MS - 6 * THIRD_OF_LEASE_MS);
			const atDeadline = delivered.extensions;

			await advanceInSteps(clock, { steps: 12, stepMs: THIRD_OF_LEASE_MS });

			expect([atDeadline, delivered.extensions]).toEqual([6, 6]);
		});

		it("leaves the delivery unsettled while the handler keeps running", async () => {
			clock.advance(HANDLER_DEADLINE_MS);

			expect(await settlesWithinATurn(pending)).toBe(false);
			expect(delivered).toMatchObject({ acked: false, nacked: false });
		});

		it("hands the delivery back once the handler returns", async () => {
			clock.advance(HANDLER_DEADLINE_MS);
			held.release();

			await pending;

			expect(delivered).toMatchObject({ acked: false, nacked: true });
		});

		it("reports the deadline as the handler's failure once it returns", async () => {
			clock.advance(HANDLER_DEADLINE_MS);
			held.release();

			await pending;

			expect(probe.failedCalls).toEqual([
				expect.objectContaining({
					msg: expect.objectContaining({ stage: "handler" }),
					error: expect.objectContaining({ name: "DeadlineExceededError" }),
				}),
			]);
		});

		it("reports what the handler threw as the cause of the exceeded deadline", async () => {
			clock.advance(HANDLER_DEADLINE_MS);
			held.fail(new Error("card service unavailable"));

			await pending;

			expect(probe.failedCalls[0].error).toMatchObject({
				name: "DeadlineExceededError",
				cause: { message: "card service unavailable" },
			});
		});

		it("parks a permanent failure thrown after the deadline", async () => {
			clock.advance(HANDLER_DEADLINE_MS);
			held.fail(new PermanentFailure("account closed"));

			await pending;

			expect(probe.parkedCalls.map(({ cause }) => cause)).toEqual([
				"permanent-failure",
			]);
		});
	});

	describe("when a handler rejects on its aborted signal", () => {
		let pending: Promise<FakeDeliveredMessage>;

		beforeEach(async () => {
			const sub = sendEmail({
				handlerDeadlineMs: HANDLER_DEADLINE_MS,
				handler: new AbortObeyingHandler(),
			});

			await workers.running(sub);
			pending = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});

			clock.advance(HANDLER_DEADLINE_MS);
		});

		it("hands the delivery back", async () => {
			const settled = await pending;
			expect(settled.nacked).toBe(true);
		});

		it("reports the deadline as its failure", async () => {
			await pending;

			expect(
				probe.failedCalls.map(({ error }) => [error.name, error.cause]),
			).toEqual([["DeadlineExceededError", undefined]]);
		});
	});
});
