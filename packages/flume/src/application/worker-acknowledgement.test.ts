import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { DEFAULT_LEASE_MS } from "../domain/subscription";
import { DeliveryMode, Topic, TopologyReadRefusedError } from "../index";
import { CallbackConsumer } from "../test-support/callback-consumer";
import { advanceInSteps } from "../test-support/clock-steps";
import { connectedBroker } from "../test-support/connected-broker";
import { elapse } from "../test-support/elapse";
import { HeldAcknowledgement } from "../test-support/held-acknowledgement";
import { jsonEnvelope } from "../test-support/json-envelope";
import { RunningWorkers } from "../test-support/running-workers";
import { sendEmail } from "../test-support/send-email";
import { settlementOf } from "../test-support/settlement-of";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { UnconfirmedDeliveries } from "../test-support/unconfirmed-deliveries";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { SettlementFaults } from "../testing/settlement-faults";
import { ThrowingProbe } from "../testing/throwing-probe";
import { Worker } from "./worker";

describe(Worker, () => {
	const topic = new Topic("user.created");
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

	it("holds the delivery's slot until the broker settles its acknowledgement", async () => {
		const consumer = new CallbackConsumer();
		await workers.running(sendEmail({ handler }), { consumer });
		const delivery = new HeldAcknowledgement({
			topic,
			id: "7",
			body: jsonEnvelope({}),
			deliveryCount: 1,
			storedAtServerMs: clock.now().getTime(),
			route: "topic",
			faults: new SettlementFaults(),
		});
		const handled = consumer.receive(delivery);

		const settledBeforeReply = await settlesWithinATurn(handled);
		delivery.confirm();
		await handled;

		expect([settledBeforeReply, delivery.acked]).toEqual([false, true]);
	});

	describe("when the broker does not confirm the ack after a successful handler", () => {
		const ackError = new Error("ack rejected");
		const LONGEST_RETRY_DELAY_MS = 500;
		const A_LEASE = {
			steps: DEFAULT_LEASE_MS / LONGEST_RETRY_DELAY_MS,
			stepMs: LONGEST_RETRY_DELAY_MS,
		};
		let unconfirmed: UnconfirmedDeliveries;

		beforeEach(() => {
			unconfirmed = new UnconfirmedDeliveries({
				workers,
				broker,
				handler,
				refusal: ackError,
			});
		});

		it("sends the acknowledgement again until the broker confirms it, and runs the handler once", async () => {
			const { pending, msg, restoreAcks } = await unconfirmed.deliver();
			await elapse(clock, LONGEST_RETRY_DELAY_MS);
			restoreAcks();

			clock.advance(LONGEST_RETRY_DELAY_MS);
			await pending;

			expect({
				settlement: settlementOf(msg),
				runs: handler.events.length,
				handled: probe.handledCalls.length,
				ackFailed: probe.ackFailedCalls,
			}).toEqual({
				settlement: { acked: true, nacked: false, parked: false },
				runs: 1,
				handled: 1,
				ackFailed: [],
			});
		});

		it.each([
			{ fraction: 0, delayMs: 250 },
			{ fraction: 0.5, delayMs: 375 },
		])(
			"waits $delayMs ms before it sends the acknowledgement again on a draw of $fraction",
			async ({ fraction, delayMs }) => {
				const { pending, msg, restoreAcks } = await unconfirmed.deliver({
					random: new FakeRandom(fraction),
				});
				restoreAcks();

				await elapse(clock, delayMs - 1);
				const early = msg.acked;
				clock.advance(1);
				await pending;

				expect({ early, due: msg.acked }).toEqual({ early: false, due: true });
			},
		);

		it("sets a broadcast redelivery aside while it sends the acknowledgement again", async () => {
			const delivery = await unconfirmed.deliver({
				delivery: DeliveryMode.Broadcast,
			});

			await broker.redeliver(delivery.sub, {
				id: "1",
				body: jsonEnvelope({ x: 1 }),
				count: 2,
			});

			expect(handler.events).toHaveLength(1);
		});

		it("acknowledges the broadcast redelivery it set aside once a lease has passed", async () => {
			const { sub, pending, msg, restoreAcks } = await unconfirmed.deliver({
				delivery: DeliveryMode.Broadcast,
			});
			msg.failAcksWith(ackError);
			restoreAcks();
			const redelivery = await broker.redeliver(sub, {
				id: "1",
				body: jsonEnvelope({ x: 1 }),
				count: 2,
			});

			await advanceInSteps(clock, A_LEASE);
			await pending;

			expect({
				runs: handler.events.length,
				redelivery: settlementOf(redelivery),
				handled: probe.handledCalls.length,
				ackFailed: probe.ackFailedCalls,
			}).toEqual({
				runs: 1,
				redelivery: { acked: true, nacked: false, parked: false },
				handled: 1,
				ackFailed: [],
			});
		});

		it("reports ackFailed once a broadcast redelivery has had its own lease, though the broker has given out another", async () => {
			const { sub, pending } = await unconfirmed.deliver({
				delivery: DeliveryMode.Broadcast,
			});
			await broker.redeliver(sub, {
				id: "1",
				body: jsonEnvelope({ x: 1 }),
				count: 2,
			});
			await advanceInSteps(clock, A_LEASE);
			await broker.redeliver(sub, {
				id: "1",
				body: jsonEnvelope({ x: 1 }),
				count: 3,
			});

			await advanceInSteps(clock, A_LEASE);
			await pending;

			expect(probe.ackFailedCalls).toHaveLength(1);
		});

		it("leaves the delivery unacknowledged for the broker to deliver again once a lease has passed", async () => {
			const delivery = await unconfirmed.deliver();

			await advanceInSteps(clock, A_LEASE);

			expect(settlementOf(await delivery.pending)).toEqual({
				acked: false,
				nacked: false,
				parked: false,
			});
		});

		it("reports ackFailed once a lease has passed, instead of handled or failed", async () => {
			const delivery = await unconfirmed.deliver();

			await advanceInSteps(clock, A_LEASE);
			await delivery.pending;

			expect({
				runs: handler.events.length,
				ackFailed: probe.ackFailedCalls,
				failed: probe.failedCalls,
				handled: probe.handledCalls,
			}).toMatchObject({
				runs: 1,
				ackFailed: [
					{ error: { name: ackError.name, message: ackError.message } },
				],
				failed: [],
				handled: [],
			});
		});

		it("gives up at the stop cutoff", async () => {
			const delivery = await unconfirmed.deliver();

			await delivery.worker.stop(AbortSignal.abort());

			expect(probe.ackFailedCalls).toHaveLength(1);
		});

		it("gives up once the subscription has ended", async () => {
			const { sub, worker: w, pending } = await unconfirmed.deliver();

			w.refuse(sub, new TopologyReadRefusedError("permission"));
			await pending;

			expect(probe.ackFailedCalls).toHaveLength(1);
		});

		describe("when the probe throws too", () => {
			it("leaves the delivery unacknowledged", async () => {
				const delivery = await unconfirmed.deliver({
					probe: new ThrowingProbe(),
				});

				await advanceInSteps(clock, A_LEASE);

				const settled = await delivery.pending;
				expect(settled.acked).toBe(false);
			});
		});
	});
});
