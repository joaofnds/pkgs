import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { Subscription } from "../adapter";
import { DEFAULT_LEASE_MS } from "../domain/subscription";
import { type Bytes, DeliveryMode } from "../index";
import { advanceInSteps } from "../test-support/clock-steps";
import { connectedBroker } from "../test-support/connected-broker";
import { consumerBySubscription } from "../test-support/consumer-by-subscription";
import { jsonEnvelope } from "../test-support/json-envelope";
import { MeddlingProbe } from "../test-support/meddling-probe";
import { observedFailure } from "../test-support/observed-failure";
import { OrderProbe } from "../test-support/order-probe";
import { RunningWorkers } from "../test-support/running-workers";
import { ScriptedConsumer } from "../test-support/scripted-consumer";
import { sendEmail } from "../test-support/send-email";
import { settlementOf } from "../test-support/settlement-of";
import { SlowHandler } from "../test-support/slow-handler";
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

	it("reports how long a handler ran before it failed", async () => {
		const sub = sendEmail({
			handler: {
				handle: async () => {
					clock.advance(30);
					throw new Error("card declined");
				},
			},
		});
		await workers.running(sub);

		await broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });

		expect(probe.failedCalls.map((call) => call.error)).toEqual([
			{
				...observedFailure({ name: "Error", message: "card declined" }),
				handlerDurationMs: 30,
			},
		]);
	});

	it("reports no handler duration for an event the handler never saw", async () => {
		const sub = sendEmail({ handler });
		await workers.running(sub);

		await broker.deliverFresh(sub, { id: "1", body: Uint8Array.of(0) });

		expect(probe.failedCalls.map((call) => call.error)).toMatchObject([
			{
				name: "UnsupportedEnvelopeVersionError",
				handlerDurationMs: undefined,
			},
		]);
	});

	it("names the instance a broadcast delivery is for", async () => {
		const sub = sendEmail({ handler, delivery: DeliveryMode.Broadcast });
		await workers.running(sub);

		await broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });

		expect(probe.handledCalls.map(({ msg }) => msg.instanceId)).toEqual([
			"0000000000000001",
		]);
	});

	it("reports a sweep step its subscription's consumer failed", async () => {
		const prepared = new ScriptedConsumer();
		await workers.running(sendEmail({ handler }), {
			consumer: consumerBySubscription({ "send-email": () => prepared }),
		});

		prepared.lifetime.sweepFailed(new Error("NOPERM XTRIM"));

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
		let succeed: () => void;

		beforeEach(async () => {
			sub = sendEmail({ handler });
			await workers.running(sub, { probe: new MeddlingProbe() });
			body = jsonEnvelope("original payload");
			succeed = handler.fail();
		});

		it("leaves the failed delivery nacked and unacknowledged", async () => {
			const first = await broker.deliverFresh(sub, { id: "1", body });

			expect(settlementOf(first)).toEqual({
				acked: false,
				nacked: true,
				parked: false,
			});
		});

		it("redelivers the original bytes", async () => {
			await broker.deliverFresh(sub, { id: "1", body });
			succeed();

			await broker.redeliver(sub, { id: "1", body, count: 2 });

			expect(handler.payloads).toEqual([
				"original payload",
				"original payload",
			]);
		});
	});

	describe("the order of reports and settlements", () => {
		let order: OrderProbe;

		beforeEach(() => {
			order = new OrderProbe(broker);
		});

		it("acks before reporting a handled message", async () => {
			const sub = sendEmail({ handler });
			await workers.running(sub, { probe: order });

			await broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({ x: 1 }),
			});

			expect(order.calls).toEqual([
				{ call: "handled", acked: true, nacked: false, parked: false },
			]);
		});

		it("reports a failure before it hands the delivery back", async () => {
			handler.fail();
			const sub = sendEmail({ handler });
			await workers.running(sub, { probe: order });

			await broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({ x: 1 }),
			});

			expect(order.calls).toEqual([
				{ call: "failed", acked: false, nacked: false, parked: false },
			]);
		});

		it("settles the park before reporting it", async () => {
			handler.fail();
			const sub = sendEmail({ handler, maxAttempts: 1 });
			await workers.running(sub, { probe: order });
			const body = jsonEnvelope({ x: 1 });

			await broker.deliverFresh(sub, { id: "1", body });

			expect(order.calls).toEqual([
				{ call: "failed", acked: false, nacked: false, parked: false },
				{ call: "parked", acked: false, nacked: false, parked: true },
			]);
		});

		describe("when the ack fails", () => {
			it("reports ackFailed without a nack", async () => {
				const sub = sendEmail({ handler });
				await workers.running(sub, { probe: order });
				broker.failAcksWith(new Error("ack rejected"));

				const pending = broker.deliverFresh(sub, {
					id: "1",
					body: jsonEnvelope({ x: 1 }),
				});
				await advanceInSteps(clock, { steps: 2, stepMs: DEFAULT_LEASE_MS });
				await pending;

				expect(order.calls).toEqual([
					{ call: "ackFailed", acked: false, nacked: false, parked: false },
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
});
