import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_LEASE_MS } from "../domain/subscription";
import { type Bytes, Subscription } from "../index";
import { advanceInSteps } from "../test-support/clock-steps";
import { connectedBroker } from "../test-support/connected-broker";
import { HeldHandler } from "../test-support/held-handler";
import { jsonEnvelope } from "../test-support/json-envelope";
import { LifetimeOverridingConsumer } from "../test-support/lifetime-overriding-consumer";
import { MeddlingProbe } from "../test-support/meddling-probe";
import { observedFailure } from "../test-support/observed-failure";
import { OrderProbe } from "../test-support/order-probe";
import { RunningWorkers } from "../test-support/running-workers";
import { sendEmail } from "../test-support/send-email";
import { settlementOf } from "../test-support/settlement-of";
import { SlowHandler } from "../test-support/slow-handler";
import { SlowProbe } from "../test-support/slow-probe";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { ThrowingProbe } from "../testing/throwing-probe";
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

	it("reports handler duration and end-to-end latency on a handled message", async () => {
		clock.set(new Date(1500));
		const sub = sendEmail({
			handler: new SlowHandler(clock, 30),
		});
		await workers.running(sub);
		const body = jsonEnvelope({ x: 1 }, new Date(1000));

		await broker.deliverFresh(sub, { id: "1", body });

		expect(probe.handledCalls[0].timing).toEqual({
			handlerDurationMs: 30,
			endToEndLatencyMs: 530,
		});
	});

	it("reports a sweep step its subscription's consumer failed", async () => {
		const consumer = new LifetimeOverridingConsumer(broker);
		await workers.running(sendEmail({ handler }), { consumer });

		consumer.lifetime.sweepFailed(new Error("NOPERM XTRIM"));

		expect(probe.sweepFailedCalls).toEqual([
			{
				topic: { name: "user.created" },
				error: observedFailure({ name: "Error", message: "NOPERM XTRIM" }),
			},
		]);
	});

	describe("when the probe throws", () => {
		it("still acks a handled message", async () => {
			const sub = sendEmail({ handler });
			await workers.running(sub, { probe: new ThrowingProbe() });

			const msg = await broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({ x: 1 }),
			});

			expect(msg.acked).toBe(true);
			expect(handler.events).toHaveLength(1);
		});

		it("still nacks a failed message", async () => {
			handler.fail();
			const sub = sendEmail({ handler });
			await workers.running(sub, { probe: new ThrowingProbe() });

			const msg = await broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({ x: 1 }),
			});

			expect(msg.nacked).toBe(true);
		});

		it("still parks an exhausted message", async () => {
			handler.fail();
			const sub = sendEmail({ handler, maxAttempts: 1 });
			await workers.running(sub, { probe: new ThrowingProbe() });
			const body = jsonEnvelope({ x: 1 });

			const dead = await broker.deliverFresh(sub, { id: "1", body });

			expect(settlementOf(dead)).toEqual(PARKED);
		});
	});

	describe("when a probe attempts to settle or overwrite a failed delivery", () => {
		let sub: Subscription;
		let body: Bytes;

		beforeEach(async () => {
			sub = sendEmail({ handler });
			await workers.running(sub, { probe: new MeddlingProbe() });
			body = jsonEnvelope("original payload");
			handler.fail();
		});

		it("leaves the failed delivery nacked and unacknowledged", async () => {
			const first = await broker.deliverFresh(sub, { id: "1", body });

			expect(first.acked).toBe(false);
			expect(first.nacked).toBe(true);
		});

		it("redelivers the original bytes", async () => {
			await broker.deliverFresh(sub, { id: "1", body });
			handler.succeed();

			await broker.redeliver(sub, { id: "1", body, count: 2 });

			expect(handler.payloads()).toEqual([
				"original payload",
				"original payload",
			]);
		});
	});

	describe("reports to the probe only after the broker side-effect", () => {
		let order: OrderProbe;

		beforeEach(() => {
			order = new OrderProbe();
		});

		it("acks before reporting a handled message", async () => {
			const sub = sendEmail({ handler });
			await workers.running(sub, {
				probe: order,
				consumer: order.observe(broker),
			});

			await broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({ x: 1 }),
			});

			expect(order.calls).toEqual([
				{ call: "handled", acked: true, nacked: false },
			]);
		});

		it("nacks before reporting a failure", async () => {
			handler.fail();
			const sub = sendEmail({ handler });
			await workers.running(sub, {
				probe: order,
				consumer: order.observe(broker),
			});

			await broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({ x: 1 }),
			});

			expect(order.calls).toEqual([
				{ call: "failed", acked: false, nacked: true },
			]);
		});

		it("settles the park before reporting it", async () => {
			handler.fail();
			const sub = sendEmail({ handler, maxAttempts: 1 });
			await workers.running(sub, {
				probe: order,
				consumer: order.observe(broker),
			});
			const body = jsonEnvelope({ x: 1 });

			await broker.deliverFresh(sub, { id: "1", body });

			expect(order.calls).toEqual([
				{ call: "failed", acked: false, nacked: false },
				{ call: "parked", acked: false, nacked: false, parked: true },
			]);
		});

		describe("when the ack fails", () => {
			it("reports ackFailed without a nack", async () => {
				const sub = sendEmail({ handler });
				await workers.running(sub, {
					probe: order,
					consumer: order.observe(broker),
				});
				broker.failAcksWith(new Error("ack rejected"));

				const pending = broker.deliverFresh(sub, {
					id: "1",
					body: jsonEnvelope({ x: 1 }),
				});
				await advanceInSteps(clock, { steps: 2, stepMs: DEFAULT_LEASE_MS });
				await pending;

				expect(order.calls).toEqual([
					{ call: "ackFailed", acked: false, nacked: false },
				]);
			});
		});
	});

	describe("when the producer-relative wall clock jumps back", () => {
		it("keeps monotonic handler time", async () => {
			const sub = sendEmail({
				handler: {
					handle: async () => {
						clock.advance(17);
						clock.set(new Date(-300));
					},
				},
			});
			await workers.running(sub);

			await broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });

			expect(probe.handledCalls[0].timing).toEqual({
				handlerDurationMs: 17,
				endToEndLatencyMs: -300,
			});
		});
	});

	describe("when the handler modifies its event", () => {
		it("preserves the original dispatch timestamp", async () => {
			const sub = sendEmail({
				handler: {
					handle: async (event) => {
						event.dispatchedAt.setTime(9000);
					},
				},
			});
			await workers.running(sub);
			clock.set(new Date(1000));

			await broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });

			expect(probe.handledCalls[0].timing.endToEndLatencyMs).toBe(1000);
		});
	});

	describe("when every probe call takes a second", () => {
		it("reports the handler's own duration", async () => {
			const slow = new SlowProbe(clock);
			const sub = sendEmail({
				handler: new SlowHandler(clock, 250),
			});
			await workers.running(sub, { probe: slow });

			await broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });

			expect(slow.recorded.handledCalls[0].timing.handlerDurationMs).toBe(250);
		});
	});

	describe("when every probe call takes a second and the handler waits", () => {
		it("reports the handler's own duration", async () => {
			const slow = new SlowProbe(clock);
			const held = new HeldHandler();
			const waited = new SlowHandler(clock, 250);
			const sub = sendEmail({
				handler: {
					handle: async (event, context) => {
						await held.handle(event, context);
						await waited.handle();
					},
				},
			});
			await workers.running(sub, { probe: slow });

			const delivered = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});
			await held.entered;
			held.release();
			await delivered;

			expect(slow.recorded.handledCalls[0].timing.handlerDurationMs).toBe(250);
		});
	});
});
