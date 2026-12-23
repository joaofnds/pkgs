import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DeadLetter } from "../domain/dead-letter";
import { Flume, JsonCodec } from "../index";
import { AbortAwaitingHandler } from "../test-support/abort-awaiting-handler";
import { AgedOrders } from "../test-support/aged-orders";
import { billingSubscription } from "../test-support/billing-subscription";
import { Deployment } from "../test-support/deployment";
import { elapse } from "../test-support/elapse";
import { nextTurn } from "../test-support/event-loop-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { passRetryDelays } from "../test-support/pass-retry-delays";
import { publishedEnvelope } from "../test-support/published-envelope";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	const startedAt = new Date("2026-06-18T12:00:00.000Z");
	const lowestJitter = 0;
	const lowestFirstRetryDelayMs = 500;
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		deployment = new Deployment(server);
		clock = new FakeClock(startedAt);
		flume = deployment.instance({
			clock,
			random: new FakeRandom(lowestJitter),
		});
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	it("exposes its namespace", () => {
		expect(flume.namespace).toBe("billing");
	});

	it("draws its instance id from the injected random source", () => {
		expect(flume.instanceId).toBe("0001020304050607");
	});

	it("emits a durable framed event", async () => {
		flume.topic("user.created");
		await flume.start();

		await flume.emit("user.created", { userId: "1" });

		expect(broker.published).toHaveLength(1);

		const envelope = publishedEnvelope(broker);

		expect(new JsonCodec().decode(envelope.payload)).toEqual({ userId: "1" });
	});

	it("stamps an emitted event from the injected clock", async () => {
		flume.topic("user.created");
		await flume.start();

		await flume.emit("user.created", "payload");

		expect(publishedEnvelope(broker).dispatchedAt).toEqual(startedAt);
	});

	it("names an emitted event from the injected random source", async () => {
		flume.topic("user.created");
		await flume.start();

		await flume.emit("user.created", "payload");

		expect(publishedEnvelope(broker).id).toMatchObject({
			producer: "billing",
			value: "fake-id-1",
		});
	});

	it("starts consuming a registered subscription", async () => {
		const handler = new RecordingHandler();
		flume.topic("user.created");
		flume.on({ topic: "user.created", subscription: "send-welcome" }, handler);

		await flume.start();

		expect(
			broker.isConsuming(
				billingSubscription({
					topic: "user.created",
					name: "send-welcome",
					handler,
				}),
			),
		).toBe(true);
	});

	it("stops consuming when stopped", async () => {
		const handler = new RecordingHandler();
		flume.topic("user.created");
		flume.on({ topic: "user.created", subscription: "send-welcome" }, handler);
		await flume.start();

		await flume.stop();

		expect(
			broker.isConsuming(
				billingSubscription({
					topic: "user.created",
					name: "send-welcome",
					handler,
				}),
			),
		).toBe(false);
	});

	it("delivers under the namespace kept apart from the subscription name", async () => {
		const handler = new RecordingHandler();
		flume.topic("user.created");
		flume.on({ topic: "user.created", subscription: "send-welcome" }, handler);
		await flume.start();

		await flume.emit("user.created", { id: 1 });
		await broker.idle();

		expect(handler.payloads()).toEqual([{ id: 1 }]);
	});

	it("jitters a failed delivery's retry from the injected random source", async () => {
		const handler = new RecordingHandler();
		handler.shouldFail = true;
		flume.topic("orders");
		flume.on({ topic: "orders", subscription: "charge" }, handler);
		await flume.start();

		await flume.emit("orders", "one");
		await broker.idle();

		expect(broker.deliveries[0].retryDelayMs).toBe(500);
	});

	describe("when a handler runs past the deadline its subscription declares", () => {
		const HANDLER_DEADLINE_MS = 1_000;
		let first: AbortSignal;

		beforeEach(async () => {
			const handler = new AbortAwaitingHandler();

			flume.topic("orders");
			flume.on({ topic: "orders", subscription: "charge" }, handler, {
				handlerDeadlineMs: HANDLER_DEADLINE_MS,
			});
			await flume.start();
			await flume.emit("orders", "one");
			first = await handler.signalOfRun(1);

			clock.advance(HANDLER_DEADLINE_MS);
			await broker.idle();
			clock.advance(lowestFirstRetryDelayMs);
			await handler.signalOfRun(2);
		});

		afterEach(() => clock.advance(HANDLER_DEADLINE_MS));

		it("aborts the handler", () => {
			expect(first.aborted).toBe(true);
		});

		it("hands its delivery back", () => {
			expect(broker.deliveries[0].nacked).toBe(true);
		});
	});

	it("allows the same name on different topics", async () => {
		const handler = new RecordingHandler();
		flume.topic("user.created");
		flume.on({ topic: "user.created", subscription: "send-welcome" }, handler);
		flume.topic("user.deleted");
		flume.on({ topic: "user.deleted", subscription: "send-welcome" }, handler);

		await flume.start();

		expect(
			broker.isConsuming(
				billingSubscription({
					topic: "user.deleted",
					name: "send-welcome",
					handler,
				}),
			),
		).toBe(true);
	});

	describe("when a handler keeps failing under the default of five attempts", () => {
		let handler: RecordingHandler;

		beforeEach(async () => {
			handler = new RecordingHandler();
			handler.shouldFail = true;
			flume.topic("orders");
			flume.on({ topic: "orders", subscription: "charge" }, handler);
			await flume.start();

			await flume.emit("orders", "one");
			await broker.idle();
			await passRetryDelays(clock, broker);
		});

		it("runs it on deliveries 1 to 5", () => {
			expect(broker.deliveries.map((msg) => msg.deliveryCount)).toEqual([
				1, 2, 3, 4, 5,
			]);
			expect(handler.events).toHaveLength(5);
		});

		it("parks the fifth delivery as exhausted", () => {
			const parked = broker.publishedTo(
				ordersSubscription("charge").parkingAddress(),
			);

			expect(
				parked.map((record) => DeadLetter.parse(record.body).details.source),
			).toEqual([{ cause: "exhausted" }]);
		});
	});

	describe("when a failing delivery's message nears its topic's age", () => {
		const nearAgeMs = 55_000;
		let aged: AgedOrders;

		beforeEach(() => {
			aged = new AgedOrders(clock);
		});

		afterEach(() => aged.deployment.stop());

		it("parks it as retention-deadline when the server stored it too long ago for a retry", async () => {
			await aged.declareAndStart();
			aged.serverClock.set(new Date(startedAt.getTime() - nearAgeMs));

			await aged.emitAndFail();

			expect([aged.handler.events.length, aged.parkedCauses()]).toEqual([
				1,
				[{ cause: "retention-deadline" }],
			]);
		});

		it("retries it while its next retry and lease fit inside its topic's age", async () => {
			await aged.declareAndStart();

			await aged.emitAndFail();

			expect([aged.broker.deliveries[0].nacked, aged.parkedCauses()]).toEqual([
				true,
				[],
			]);
		});

		it("retries a redriven delivery whatever its topic's age, since its redrive route has none", async () => {
			await aged.declareAndStart();
			aged.serverClock.set(new Date(startedAt.getTime() - nearAgeMs));
			await aged.emitAndFail();

			await aged.flume.redrive(
				{ topic: "orders", subscription: "charge" },
				{ limit: 10 },
			);
			await aged.broker.idle();

			expect([aged.broker.deliveries[1].nacked, aged.parkedCauses()]).toEqual([
				true,
				[{ cause: "retention-deadline" }],
			]);
		});

		it("measures its time left by the server's clock when the instance's clock runs ahead", async () => {
			aged.serverClock.set(new Date(startedAt.getTime() - nearAgeMs));
			await aged.declareAndStart();

			await aged.emitAndFail();

			expect(aged.parkedCauses()).toEqual([]);
		});

		it("follows the server's clock on each periodic re-read", async () => {
			await aged.declareAndStart();
			clock.advance(60_000);
			aged.serverClock.set(new Date(startedAt.getTime() + 60_000 - nearAgeMs));
			await nextTurn();

			await aged.emitAndFail();

			expect(aged.parkedCauses()).toEqual([]);
		});

		it("takes the age of a topic another namespace declares after the start", async () => {
			await aged.flume.start();
			await aged.deployment.started(
				(owner) => owner.topic("orders", { retention: AgedOrders.RETENTION }),
				{ namespace: "orders" },
			);
			await elapse(clock, 60_000);
			aged.serverClock.set(new Date(startedAt.getTime() - nearAgeMs));

			await aged.emitAndFail();

			expect(aged.parkedCauses()).toEqual([{ cause: "retention-deadline" }]);
		});
	});
});
