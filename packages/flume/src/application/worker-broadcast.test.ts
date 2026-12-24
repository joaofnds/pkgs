import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { PermanentFailure } from "../domain/permanent-failure";
import {
	DeliveryMode,
	SettlementUnconfirmedError,
	Subscription,
	TopologyReadRefusedError,
} from "../index";
import { advanceInSteps } from "../test-support/clock-steps";
import { connectedBroker } from "../test-support/connected-broker";
import { DeliveringOnActivation } from "../test-support/delivering-on-activation";
import { elapse } from "../test-support/elapse";
import { HeldHandler } from "../test-support/held-handler";
import { heldOrdersDelivery } from "../test-support/held-orders-delivery";
import { jsonEnvelope } from "../test-support/json-envelope";
import { nextTurn } from "../test-support/next-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { RunningWorkers } from "../test-support/running-workers";
import { sendEmail } from "../test-support/send-email";
import { settlementOf } from "../test-support/settlement-of";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { ThrowingHandler } from "../test-support/throwing-handler";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { Worker } from "./worker";

const LEASE_MS = 5_000;
const THIRD_OF_LEASE_MS = 1_666;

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

	describe("when a broadcast delivery cannot run again", () => {
		it.each([
			{
				failure: "a permanent failure",
				terms: {
					handler: new ThrowingHandler(new PermanentFailure("account closed")),
				},
				deliver: (broker: FakeBroker, sub: Subscription) =>
					broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) }),
				cause: "permanent-failure",
			},
			{
				failure: "an exhausting failure",
				terms: {
					handler: new ThrowingHandler(new Error("charge declined")),
					maxAttempts: 1,
				},
				deliver: (broker: FakeBroker, sub: Subscription) =>
					broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) }),
				cause: "exhausted",
			},
			{
				failure: "a count past its limit",
				terms: { maxAttempts: 1 },
				deliver: (broker: FakeBroker, sub: Subscription) =>
					broker.redeliver(sub, {
						id: "1",
						body: jsonEnvelope({}),
						count: 2,
					}),
				cause: "delivery-limit",
			},
			{
				failure: "a malformed frame",
				terms: {},
				deliver: (broker: FakeBroker, sub: Subscription) =>
					broker.deliverFresh(sub, { id: "1", body: Uint8Array.of(3) }),
				cause: "invalid-envelope",
			},
			{
				failure: "a frame of an unsupported version",
				terms: {},
				deliver: (broker: FakeBroker, sub: Subscription) =>
					broker.deliverFresh(sub, { id: "1", body: Uint8Array.of(2) }),
				cause: "unsupported-envelope-version",
			},
		] as const)(
			"drops it after $failure, acknowledges it and counts it",
			async ({ terms, deliver, cause }) => {
				const sub = sendEmail({
					handler,
					...terms,
					delivery: DeliveryMode.Broadcast,
				});
				const w = await workers.running(sub);

				const delivery = await deliver(broker, sub);

				expect({
					settlement: settlementOf(delivery),
					parkedRecords: broker.parkedBy(sub),
					dropped: probe.droppedCalls.map((call) => call.cause),
					counted: w.status().subscriptions.map((s) => s.dropped),
				}).toEqual({
					settlement: { acked: true, nacked: false, parked: false },
					parkedRecords: [],
					dropped: [cause],
					counted: [1],
				});
			},
		);
	});

	describe("when a broadcast delivery fails", () => {
		const FIRST_DELAY_MS = 750;

		it("runs it again in place after the retry delay and acknowledges it", async () => {
			const sub = sendEmail({
				handler,
				maxAttempts: 3,
				delivery: DeliveryMode.Broadcast,
			});
			await workers.running(sub);
			handler.fail();
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});
			await nextTurn();
			handler.succeed();

			await elapse(clock, FIRST_DELAY_MS);
			const delivery = await delivering;

			expect({
				attempts: handler.events.map((event) => event.deliveryCount),
				settlement: settlementOf(delivery),
			}).toEqual({
				attempts: [1, 2],
				settlement: { acked: true, nacked: false, parked: false },
			});
		});

		it("reports each attempt with its own count", async () => {
			const sub = sendEmail({
				handler,
				maxAttempts: 3,
				delivery: DeliveryMode.Broadcast,
			});
			await workers.running(sub);
			handler.fail();
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});
			await nextTurn();
			handler.succeed();

			await elapse(clock, FIRST_DELAY_MS);
			await delivering;

			expect({
				failed: probe.failedCalls.map((call) => call.msg.deliveryCount),
				handled: probe.handledCalls.map((call) => call.msg.deliveryCount),
			}).toEqual({ failed: [1], handled: [2] });
		});

		it("waits the whole retry delay before running it again", async () => {
			const sub = sendEmail({
				handler,
				maxAttempts: 3,
				delivery: DeliveryMode.Broadcast,
			});
			await workers.running(sub);
			handler.fail();
			void broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });
			await nextTurn();

			await elapse(clock, FIRST_DELAY_MS - 1);

			expect(handler.events).toHaveLength(1);
		});

		it("extends its lease while it waits out the retry delay", async () => {
			const sub = sendEmail({
				handler,
				maxAttempts: 5,
				delivery: DeliveryMode.Broadcast,
				leaseMs: 6_000,
			});
			await workers.running(sub);
			handler.fail();
			void broker.redeliver(sub, { id: "1", body: jsonEnvelope({}), count: 3 });
			await nextTurn();

			await advanceInSteps(clock, { steps: 2, stepMs: 1_100 });

			expect({
				attempts: handler.events.length,
				extensions: broker.deliveries.map((msg) => msg.extensions),
			}).toEqual({ attempts: 1, extensions: [1] });
		});

		it("extends its lease every third of it across short runs and retry delays", async () => {
			const sub = sendEmail({
				handler,
				maxAttempts: 5,
				delivery: DeliveryMode.Broadcast,
				leaseMs: 6_000,
			});
			await workers.running(sub);
			handler.fail();
			void broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });
			await nextTurn();

			await advanceInSteps(clock, { steps: 9, stepMs: 250 });

			expect({
				attempts: handler.events.length,
				extensions: broker.deliveries.map((msg) => msg.extensions),
			}).toEqual({ attempts: 3, extensions: [1] });
		});

		it("runs it no more once the worker stops during the retry delay", async () => {
			const sub = sendEmail({
				handler,
				maxAttempts: 3,
				delivery: DeliveryMode.Broadcast,
			});
			const w = await workers.running(sub);
			handler.fail();
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});
			await nextTurn();

			await w.stop(AbortSignal.abort());
			await delivering;
			await elapse(clock, FIRST_DELAY_MS);

			expect(handler.events).toHaveLength(1);
		});

		it("drops it as stopped once the cutoff passes during the retry delay", async () => {
			const sub = sendEmail({
				handler,
				maxAttempts: 3,
				delivery: DeliveryMode.Broadcast,
			});
			const w = await workers.running(sub);
			handler.fail();
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});
			await nextTurn();

			await w.stop(AbortSignal.abort());
			const delivery = await delivering;

			expect({
				attempts: handler.events.length,
				settlement: settlementOf(delivery),
				dropped: probe.droppedCalls.map((call) => call.cause),
				counted: w.status().subscriptions.map((s) => s.dropped),
			}).toEqual({
				attempts: 1,
				settlement: { acked: true, nacked: false, parked: false },
				dropped: ["stopped"],
				counted: [1],
			});
		});

		it("drops it as exhausted once its last attempt in place fails", async () => {
			const sub = sendEmail({
				handler,
				maxAttempts: 2,
				delivery: DeliveryMode.Broadcast,
			});
			const w = await workers.running(sub);
			handler.fail();
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});
			await nextTurn();

			await elapse(clock, FIRST_DELAY_MS);
			const delivery = await delivering;

			expect({
				attempts: handler.events.length,
				settlement: settlementOf(delivery),
				dropped: probe.droppedCalls.map((call) => call.cause),
				counted: w.status().subscriptions.map((s) => s.dropped),
			}).toEqual({
				attempts: 2,
				settlement: { acked: true, nacked: false, parked: false },
				dropped: ["exhausted"],
				counted: [1],
			});
		});

		it("holds on to it until the broker confirms its drop", async () => {
			const delivery = heldOrdersDelivery();
			const consumer = new DeliveringOnActivation(delivery);
			const sub = ordersSubscription("charge", {
				handler,
				maxAttempts: 2,
				delivery: DeliveryMode.Broadcast,
			});
			handler.fail();
			const w = await workers.running(sub, { consumer });
			await nextTurn();
			void w.stop(AbortSignal.abort());
			const unconfirmed = await settlesWithinATurn(consumer.delivered);

			delivery.confirm();

			expect({
				unconfirmed,
				confirmed: await settlesWithinATurn(consumer.delivered),
			}).toEqual({ unconfirmed: false, confirmed: true });
		});

		describe("when its handler overran the deadline and a third of the lease", () => {
			it("extends its lease at once", async () => {
				const overran = Promise.withResolvers<void>();
				const sub = sendEmail({
					delivery: DeliveryMode.Broadcast,
					leaseMs: 6_000,
					handlerDeadlineMs: 1_000,
					handler: { handle: () => overran.promise },
				});
				await workers.running(sub);
				void broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });
				await advanceInSteps(clock, { steps: 5, stepMs: 1_000 });

				overran.resolve();
				await nextTurn();
				await elapse(clock, 0);

				expect(broker.deliveries.map((msg) => msg.extensions)).toEqual([1]);
			});
		});

		describe("when its subscription ends during the retry delay", () => {
			it("lets go of it at once, reporting that it could not settle it", async () => {
				const sub = sendEmail({
					handler,
					maxAttempts: 3,
					delivery: DeliveryMode.Broadcast,
				});
				const w = await workers.running(sub);
				handler.fail();
				const delivering = broker.deliverFresh(sub, {
					id: "1",
					body: jsonEnvelope({}),
				});
				await nextTurn();

				w.refuse(sub, new TopologyReadRefusedError("permission"));

				expect({
					released: await settlesWithinATurn(delivering),
					attempts: handler.events.length,
					unsettled: probe.ackFailedCalls.map(({ error }) => error.name),
				}).toEqual({
					released: true,
					attempts: 1,
					unsettled: [SettlementUnconfirmedError.name],
				});
			});
		});
	});

	describe("when a message is redelivered while its handler still runs", () => {
		let held: HeldHandler;

		beforeEach(() => {
			held = new HeldHandler();
		});

		afterEach(() => held.release());

		it("sets a broadcast redelivery aside and acknowledges it once the running handler succeeds", async () => {
			const sub = sendEmail({
				handler: held,
				delivery: DeliveryMode.Broadcast,
			});
			await workers.running(sub);
			const first = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});
			await held.entered;

			const redelivery = await broker.redeliver(sub, {
				id: "1",
				body: jsonEnvelope({}),
				count: 2,
			});
			held.release();

			expect({
				runs: held.runs,
				first: settlementOf(await first),
				redelivery: settlementOf(redelivery),
			}).toEqual({
				runs: 1,
				first: { acked: false, nacked: false, parked: false },
				redelivery: { acked: true, nacked: false, parked: false },
			});
		});

		it("runs a broadcast redelivery that arrives after the first run settled", async () => {
			const sub = sendEmail({
				handler: held,
				delivery: DeliveryMode.Broadcast,
			});
			await workers.running(sub);
			held.release();
			await broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });

			const redelivery = await broker.redeliver(sub, {
				id: "1",
				body: jsonEnvelope({}),
				count: 2,
			});

			expect({ runs: held.runs, redelivery: settlementOf(redelivery) }).toEqual(
				{
					runs: 2,
					redelivery: { acked: true, nacked: false, parked: false },
				},
			);
		});

		it("runs a new event that a recreated topic numbers like the one still running", async () => {
			const sub = sendEmail({
				handler: held,
				delivery: DeliveryMode.Broadcast,
			});
			await workers.running(sub);
			const first = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
				storedAtServerMs: 1_000,
			});
			await held.entered;

			const second = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
				storedAtServerMs: 2_000,
			});
			await nextTurn();
			const runsAtOnce = held.runs;
			held.release();
			await Promise.all([first, second]);

			expect(runsAtOnce).toBe(2);
		});

		it("runs a competing redelivery while the first run still runs", async () => {
			const sub = sendEmail({
				handler: held,
				delivery: DeliveryMode.Competing,
			});
			await workers.running(sub);
			const first = broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
			});
			await held.entered;

			const redelivery = broker.redeliver(sub, {
				id: "1",
				body: jsonEnvelope({}),
				count: 2,
			});
			await nextTurn();
			const runsAtOnce = held.runs;
			held.release();
			await Promise.all([first, redelivery]);

			expect(runsAtOnce).toBe(2);
		});
	});

	describe("when a broadcast delivery outlives its lease while its handler runs", () => {
		let held: HeldHandler;
		let sub: Subscription;
		let pending: Promise<FakeDeliveredMessage>;
		let delivered: FakeDeliveredMessage;

		beforeEach(async () => {
			held = new HeldHandler();
			sub = sendEmail({
				delivery: DeliveryMode.Broadcast,
				leaseMs: LEASE_MS,
				handler: held,
			});

			await workers.running(sub);
			pending = broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) });
			await held.entered;
			delivered = broker.deliveries[0];
			delivered.fence();
		});

		afterEach(async () => {
			held.release();
			await advanceInSteps(clock, { steps: 12, stepMs: THIRD_OF_LEASE_MS });
			await pending;
		});

		it("extends the copy the broker gave out last", async () => {
			const redelivered = await broker.redeliver(sub, {
				id: "1",
				body: jsonEnvelope({}),
				count: 2,
			});

			await advanceInSteps(clock, { steps: 3, stepMs: THIRD_OF_LEASE_MS });

			expect([delivered.fencedExtensions, redelivered.extensions]).toEqual([
				0, 3,
			]);
		});

		describe("when the handler runs again", () => {
			it("extends a copy found fenced no more", async () => {
				await elapse(clock, THIRD_OF_LEASE_MS);
				held.fail(new Error("cache unavailable"));

				await advanceInSteps(clock, { steps: 6, stepMs: THIRD_OF_LEASE_MS });

				expect(delivered.fencedExtensions).toBe(1);
			});
		});
	});
});
