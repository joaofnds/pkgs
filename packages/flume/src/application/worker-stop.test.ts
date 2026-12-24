import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { PermanentFailure } from "../domain/permanent-failure";
import { DEFAULT_LEASE_MS } from "../domain/subscription";
import {
	DeliveryMode,
	SettlementUnconfirmedError,
	Subscription,
	TopologyReadRefusedError,
	WorkerAlreadyStartedError,
	WorkerStopFailedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { CallbackConsumer } from "../test-support/callback-consumer";
import { connectedBroker } from "../test-support/connected-broker";
import { consumerStopFailure } from "../test-support/consumer-stop-failure";
import { DeclaredWorker } from "../test-support/declared-worker";
import { DecodingCodec } from "../test-support/decoding-codec";
import { HeldHandler } from "../test-support/held-handler";
import { jsonEnvelope } from "../test-support/json-envelope";
import { LifetimeOverridingConsumer } from "../test-support/lifetime-overriding-consumer";
import { nextTurn } from "../test-support/next-turn";
import { RefusingConsumer } from "../test-support/refusing-consumer";
import { rejectionOf } from "../test-support/rejection-of";
import { RunningWorkers } from "../test-support/running-workers";
import { sendEmail } from "../test-support/send-email";
import { settlementOf } from "../test-support/settlement-of";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { StopOverridingConsumer } from "../test-support/stop-overriding-consumer";
import { unsettlingBinding } from "../test-support/unsettling-binding";
import { userCreatedDelivery } from "../test-support/user-created-delivery";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { DeadlineExceededError } from "./deadline-exceeded-error";
import { Worker } from "./worker";

const INSTANCE = "0000000000000001";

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

	it("hands back a delivery that arrives once its subscription was refused", async () => {
		const consumer = new CallbackConsumer();
		const sub = sendEmail({ handler });
		const w = await workers.running(sub, { consumer });
		const delivery = userCreatedDelivery(clock);
		w.refuse(sub, new TopologyReadRefusedError("permission"));

		await consumer.receive(delivery);

		expect(settlementOf(delivery)).toEqual({
			acked: false,
			nacked: true,
			parked: false,
		});
	});

	it("stops delivering after stop", async () => {
		const sub = sendEmail({ handler });
		const w = await workers.running(sub);

		await w.stop(AbortSignal.abort());

		expect(broker.isConsuming(sub)).toBe(false);
	});

	it("waits at its stop for a handler its consumer no longer waits for", async () => {
		const consumer = new CallbackConsumer();
		const finish = Promise.withResolvers<void>();
		const w = await workers.running(
			sendEmail({ handler: { handle: () => finish.promise } }),
			{ consumer },
		);
		const handled = consumer.receive(userCreatedDelivery(clock));

		const stopped = w.stop(new AbortController().signal);
		const stoppedWhileHandling = await settlesWithinATurn(stopped);
		finish.resolve();
		await handled;

		expect([stoppedWhileHandling, await settlesWithinATurn(stopped)]).toEqual([
			false,
			true,
		]);
	});

	describe("when decoding synchronously stops the worker", () => {
		let sub: Subscription;
		let w: DeclaredWorker;

		beforeEach(async () => {
			sub = sendEmail({ handler });
			w = workers.create({
				codec: new DecodingCodec(() => {
					void w.stop(AbortSignal.abort());
					return "decoded";
				}),
			});
			w.register(sub);
			await w.startDeclared();
		});

		it("rejects the delivery with an abort", async () => {
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});

			expect(await rejectionOf(delivering)).toEqual(
				anError(DOMException, { name: "AbortError" }),
			);
		});

		it("keeps the original pending", async () => {
			await rejectionOf(
				broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) }),
			);

			await w.ended;

			expect(broker.deliveries).toMatchObject([
				{ acked: false, nacked: false, parked: undefined },
			]);
		});

		it("never invokes the handler", async () => {
			await rejectionOf(
				broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) }),
			);

			await w.ended;

			expect(handler.events).toHaveLength(0);
			expect(probe.handledCalls).toHaveLength(0);
		});

		it("reports an admission failure", async () => {
			await rejectionOf(
				broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) }),
			);

			await w.ended;

			expect(probe.failedCalls[0].msg).toMatchObject({
				stage: "admission",
				handlerInvoked: false,
				deliveryCount: 1,
			});
		});
	});

	describe("when the consumer fails during decode", () => {
		let sub: Subscription;

		beforeEach(async () => {
			sub = sendEmail({ handler });

			const consumer = new LifetimeOverridingConsumer(broker);

			await workers.running(sub, {
				consumer,
				codec: new DecodingCodec(() => {
					consumer.lifetime.fail("failed");
					return "decoded";
				}),
			});
		});

		it("rejects the delivery with an abort", async () => {
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});

			expect(await rejectionOf(delivering)).toEqual(
				anError(DOMException, { name: "AbortError" }),
			);
		});

		it("refuses handler entry", async () => {
			await rejectionOf(
				broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) }),
			);

			expect(handler.events).toHaveLength(0);
		});

		it("reports an admission failure", async () => {
			await rejectionOf(
				broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) }),
			);

			expect(probe.failedCalls[0].msg).toMatchObject({
				stage: "admission",
				handlerInvoked: false,
			});
		});
	});

	describe("when a delivery arrives as the stop begins", () => {
		let consumer: CallbackConsumer;

		beforeEach(() => {
			consumer = new CallbackConsumer();
		});

		it("hands a competing delivery back at once", async () => {
			const delivery = userCreatedDelivery(clock);
			await workers.stopping(sendEmail({ handler }), { consumer });

			await consumer.receive(delivery);

			expect(delivery).toMatchObject({
				acked: false,
				nacked: true,
				retryDelayMs: 0,
			});
		});

		it("never runs the handler", async () => {
			const delivery = userCreatedDelivery(clock);
			await workers.stopping(sendEmail({ handler }), { consumer });

			await consumer.receive(delivery);

			expect(handler.events).toEqual([]);
		});

		it("leaves a broadcast delivery, which only this instance reads", async () => {
			const delivery = userCreatedDelivery(clock, { instanceId: INSTANCE });
			await workers.stopping(
				sendEmail({ handler, delivery: DeliveryMode.Broadcast }),
				{ consumer },
			);

			await consumer.receive(delivery);

			expect(settlementOf(delivery)).toEqual({
				acked: false,
				nacked: false,
				parked: false,
			});
		});

		it("reports a hand-back the broker refuses", async () => {
			const delivery = userCreatedDelivery(clock, {
				binding: unsettlingBinding,
			});
			await workers.stopping(sendEmail({ handler }), { consumer });

			await consumer.receive(delivery);

			expect(probe.handBackFailedCalls).toMatchObject([
				{
					msg: { stage: "nack", handlerInvoked: false },
					error: { name: SettlementUnconfirmedError.name },
				},
			]);
		});
	});

	describe("when a handler has returned", () => {
		it.each([
			{
				event: "the worker stops",
				end: (w: DeclaredWorker) => w.stop(AbortSignal.abort()),
			},
			{
				event: "its subscription is refused",
				end: (w: DeclaredWorker, sub: Subscription) =>
					w.refuse(sub, new TopologyReadRefusedError("permission")),
			},
		])("leaves its signal as it was once $event", async ({ end }) => {
			const held = new HeldHandler();
			const sub = sendEmail({ handler: held });
			const w = await workers.running(sub);
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});
			const signal = await held.entered;
			held.release();
			await delivering;

			await end(w, sub);

			expect(signal.aborted).toBe(false);
		});
	});

	describe("when stopped while a handler runs", () => {
		let held: HeldHandler;
		let signal: AbortSignal;
		let pending: Promise<FakeDeliveredMessage>;
		let cutoff: AbortController;
		let stopping: Promise<void>;

		beforeEach(async () => {
			held = new HeldHandler();

			const sub = sendEmail({
				handler: held,
			});
			const w = await workers.running(sub);

			pending = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});
			signal = await held.entered;
			cutoff = new AbortController();
			stopping = w.stop(cutoff.signal);
		});

		afterEach(async () => {
			held.release();
			cutoff.abort();
			await pending;
			await stopping;
		});

		it("leaves the handler's signal live until the cutoff", () => {
			expect(signal.aborted).toBe(false);
		});

		it("acknowledges a handler that finishes before the cutoff", async () => {
			held.release();

			expect(settlementOf(await pending)).toEqual({
				acked: true,
				nacked: false,
				parked: false,
			});
		});

		describe("when the cutoff passes before the handler finishes", () => {
			const stopDeadline = new DeadlineExceededError({
				operation: "stop",
				deadlineMs: 1_000,
			});

			beforeEach(() => {
				cutoff.abort(stopDeadline);
			});

			it("aborts the handler's signal with the cutoff's reason", () => {
				expect(signal.reason).toBe(stopDeadline);
			});

			it("hands the delivery back at once", async () => {
				expect(await pending).toMatchObject({
					acked: false,
					nacked: true,
					retryDelayMs: 0,
				});
			});

			it("ends the stop without waiting on the handler", async () => {
				expect(await settlesWithinATurn(stopping)).toBe(true);
			});

			it("reports the attempt failed by the cutoff", async () => {
				await pending;

				expect(probe.failedCalls.map(({ error }) => error.name)).toEqual([
					"DeadlineExceededError",
				]);
			});

			it("stops extending the delivery", async () => {
				clock.advance(DEFAULT_LEASE_MS);

				expect(await pending).toMatchObject({ extensions: 0 });
			});

			describe("when the handler finishes after the hand-back", () => {
				beforeEach(async () => {
					await pending;
					held.release();
					await nextTurn();
				});

				it("settles nothing more", async () => {
					expect(settlementOf(await pending)).toEqual({
						acked: false,
						nacked: true,
						parked: false,
					});
				});

				it("reports the acknowledgement it could not make as unconfirmed", () => {
					expect(probe.ackFailedCalls.map(({ error }) => error.name)).toEqual([
						"SettlementUnconfirmedError",
					]);
				});
			});

			describe("when the handler fails after the hand-back", () => {
				beforeEach(async () => {
					await pending;
					held.fail(new Error("the order cannot be charged"));
					await nextTurn();
				});

				it("reports the attempt failed once, by the cutoff", () => {
					expect(probe.failedCalls.map(({ error }) => error.name)).toEqual([
						"DeadlineExceededError",
					]);
				});

				it("reports no acknowledgement as unconfirmed", () => {
					expect(probe.ackFailedCalls).toEqual([]);
				});
			});
		});
	});

	describe("when its subscription is refused while a handler runs", () => {
		const unconfirmed = [{ error: { name: SettlementUnconfirmedError.name } }];
		const refusal = new TopologyReadRefusedError("permission");
		let held: HeldHandler;
		let signal: AbortSignal;
		let delivery: FakeDeliveredMessage;
		let settled: Promise<unknown>;

		beforeEach(async () => {
			held = new HeldHandler();

			const sub = sendEmail({ handler: held });
			const w = await workers.running(sub);
			const pending = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});

			settled = Promise.allSettled([pending]);
			signal = await held.entered;
			delivery = broker.deliveries[0];
			w.refuse(sub, refusal);
		});

		afterEach(async () => {
			held.release();
			await settled;
		});

		it("aborts the handler's signal with the refusal", () => {
			expect(signal.reason).toBe(refusal);
		});

		describe("when the handler finishes", () => {
			beforeEach(async () => {
				held.release();
				await settled;
			});

			it("leaves the delivery unacknowledged", () => {
				expect(delivery.acked).toBe(false);
			});

			it("reports the acknowledgement as unconfirmed", () => {
				expect(probe.ackFailedCalls).toMatchObject(unconfirmed);
			});
		});

		describe("when the handler fails", () => {
			beforeEach(async () => {
				held.fail(new Error("the order cannot be charged"));
				await settled;
			});

			it("hands nothing back", () => {
				expect(delivery.nacked).toBe(false);
			});

			it("reports the hand-back as unconfirmed", () => {
				expect(probe.handBackFailedCalls).toMatchObject(unconfirmed);
			});
		});

		describe("when the handler fails permanently", () => {
			beforeEach(async () => {
				held.fail(new PermanentFailure("account closed"));
				await settled;
			});

			it("parks nothing", () => {
				expect(delivery.parked).toBeUndefined();
			});

			it("reports the park as unconfirmed", () => {
				expect(probe.parkFailedCalls).toMatchObject(unconfirmed);
			});
		});
	});

	describe("when the cutoff passes while a broadcast handler runs", () => {
		let held: HeldHandler;
		let w: DeclaredWorker;
		let delivery: FakeDeliveredMessage;

		beforeEach(async () => {
			held = new HeldHandler();

			const sub = sendEmail({
				delivery: DeliveryMode.Broadcast,
				handler: held,
			});

			w = await workers.running(sub);

			const pending = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});

			await held.entered;

			const stopping = w.stop(
				AbortSignal.abort(
					new DeadlineExceededError({ operation: "stop", deadlineMs: 1_000 }),
				),
			);

			delivery = await pending;
			await stopping;
		});

		afterEach(() => held.release());

		it("drops the delivery as stopped, acknowledges it and counts it", () => {
			expect({
				settlement: settlementOf(delivery),
				dropped: probe.droppedCalls.map((call) => call.cause),
				counted: w.status().subscriptions.map((s) => s.dropped),
			}).toEqual({
				settlement: { acked: true, nacked: false, parked: false },
				dropped: ["stopped"],
				counted: [1],
			});
		});

		it("reports the attempt failed by the cutoff", () => {
			expect(probe.failedCalls.map(({ error }) => error.name)).toEqual([
				"DeadlineExceededError",
			]);
		});

		describe("when the handler finishes after the drop", () => {
			it("reports nothing unconfirmed", async () => {
				held.release();

				await nextTurn();

				expect(probe.ackFailedCalls).toEqual([]);
			});
		});
	});

	describe("start", () => {
		describe("after a failed start", () => {
			const failure = new Error("denied");
			let consumer: RefusingConsumer;
			let w: DeclaredWorker;

			beforeEach(async () => {
				consumer = new RefusingConsumer(broker, { failing: failure });
				w = workers.create({ consumer });
				w.register(sendEmail({ handler, name: "sibling" }));
				w.register(sendEmail({ handler, name: "failing" }));
				await rejectionOf(w.startDeclared());
			});

			it("rejects a retry", async () => {
				const retry = w.startDeclared();

				expect(await rejectionOf(retry)).toEqual(
					anError(WorkerAlreadyStartedError),
				);
			});

			it("stops the sibling's prepared consumer", () => {
				expect(consumer.prepared).toMatchObject([
					{ lifetime: { state: { status: "stopped" } } },
				]);
			});

			it("ends terminal with the consumer failure", async () => {
				expect(await w.ended).toMatchObject({
					status: "terminal",
					reason: "failed",
				});
			});
		});

		describe("when it has started", () => {
			it("rejects a second start", async () => {
				const w = await workers.running(sendEmail({ handler }));

				const again = w.startDeclared();

				expect(await rejectionOf(again)).toEqual(
					anError(WorkerAlreadyStartedError),
				);
			});

			it("rejects a registration", async () => {
				const w = await workers.running(sendEmail({ handler, name: "one" }));

				expect(() => w.register(sendEmail({ handler, name: "two" }))).toThrow(
					anError(WorkerAlreadyStartedError),
				);
			});
		});

		describe("when it has stopped", () => {
			it("rejects a restart", async () => {
				const w = await workers.running(sendEmail({ handler }));
				await w.stop(AbortSignal.abort());

				const restart = w.startDeclared();

				expect(await rejectionOf(restart)).toEqual(
					anError(WorkerAlreadyStartedError),
				);
			});

			it("leaves no consumer reading after a refused restart", async () => {
				const sub = sendEmail({ handler });
				const w = await workers.running(sub);
				await w.stop(AbortSignal.abort());

				await rejectionOf(w.startDeclared());

				expect(broker.isConsuming(sub)).toBe(false);
			});

			it("rejects a registration", async () => {
				const w = workers.create();
				await w.stop(AbortSignal.abort());

				expect(() => w.register(sendEmail({ handler }))).toThrow(
					anError(WorkerAlreadyStartedError),
				);
			});
		});

		describe("when it stopped before any start", () => {
			it("rejects a start", async () => {
				const w = workers.create();
				w.register(sendEmail({ handler }));
				await w.stop(AbortSignal.abort());

				const start = w.startDeclared();

				expect(await rejectionOf(start)).toEqual(
					anError(WorkerAlreadyStartedError),
				);
			});
		});
	});

	describe("when consumers fail to stop", () => {
		const first = new Error("first stop failed");
		const third = new Error("third stop failed");

		it("stops the other consumers while one stop is still pending", async () => {
			const held = Promise.withResolvers<void>();
			const second = sendEmail({ handler, name: "second" });
			const consumer = new StopOverridingConsumer(
				broker,
				new Map([["first", () => held.promise]]),
			);
			const w = workers.create({ consumer });
			w.register(sendEmail({ handler, name: "first" }));
			w.register(second);
			await w.startDeclared();

			const stopping = w.stop(AbortSignal.abort());
			await nextTurn();
			const secondConsumes = broker.isConsuming(second);
			held.resolve();
			await stopping;

			expect(secondConsumes).toBe(false);
		});

		describe("with three consumers where the first and third fail", () => {
			let second: Subscription;
			let w: DeclaredWorker;

			beforeEach(async () => {
				const consumer = new StopOverridingConsumer(
					broker,
					new Map([
						["first", () => Promise.reject(first)],
						["third", () => Promise.reject(third)],
					]),
				);

				second = sendEmail({ handler, name: "second" });
				w = workers.create({ consumer });
				w.register(sendEmail({ handler, name: "first" }));
				w.register(second);
				w.register(sendEmail({ handler, name: "third" }));
				await w.startDeclared();
			});

			it("rejects with every cause", async () => {
				const stopping = w.stop(AbortSignal.abort());

				expect(await rejectionOf(stopping)).toEqual(
					anError(WorkerStopFailedError, {
						errors: [
							consumerStopFailure("first", first),
							consumerStopFailure("third", third),
						],
					}),
				);
			});

			it("still stops every other consumer", async () => {
				await rejectionOf(w.stop(AbortSignal.abort()));

				expect(broker.isConsuming(second)).toBe(false);
			});
		});

		describe("when a single consumer fails to stop", () => {
			it("rejects", async () => {
				const consumer = new StopOverridingConsumer(
					broker,
					new Map([["first", () => Promise.reject(first)]]),
				);
				const w = await workers.running(sendEmail({ handler, name: "first" }), {
					consumer,
				});

				const stopping = w.stop(AbortSignal.abort());

				expect(await rejectionOf(stopping)).toMatchObject({
					errors: [consumerStopFailure("first", first)],
				});
			});
		});
	});
});
