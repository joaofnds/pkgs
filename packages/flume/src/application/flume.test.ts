import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	DuplicateSubscriptionError,
	Envelope,
	type EventHandler,
	Flume,
	InvalidFlumeConfigurationError,
	JsonCodec,
	JsonRecord,
	RetryPolicy,
	Subscription,
	SystemClock,
	Topic,
} from "../index";
import { rejectionOf } from "../test-support/rejection-of";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { RecordingHandler } from "../testing/recording-handler";

function billingSubscription(
	topic: string,
	name: string,
	handler: EventHandler,
	retry = new RetryPolicy({ maxAttempts: 1 }),
): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		namespace: "billing",
		name,
		handler,
		retry,
		delivery: DeliveryMode.Competing,
	});
}

describe(Flume, () => {
	const startedAt = new Date("2026-06-18T12:00:00.000Z");
	const lowestJitter = 0;
	let broker: FakeBroker;
	let flume: Flume;

	beforeEach(() => {
		broker = new FakeBroker();
		flume = new Flume({
			namespace: "billing",
			broker,
			codec: new JsonCodec(),
			clock: new FakeClock(startedAt),
			random: new FakeRandom(lowestJitter),
			probe: new FakeProbe(),
		});
	});

	afterEach(() => flume.stop());

	it("exposes its namespace", () => {
		expect(flume.namespace).toBe("billing");
	});

	it("emits a durable framed event", async () => {
		await flume.emit("user.created", new JsonRecord([["userId", "1"]]));

		expect(broker.published).toHaveLength(1);
		const envelope = Envelope.parse(broker.published[0].body);
		expect(new JsonCodec().decode(envelope.payload)).toEqual({ userId: "1" });
	});

	it("stamps an emitted event from the injected clock", async () => {
		await flume.emit("user.created", "payload");

		expect(Envelope.parse(broker.published[0].body).dispatchedAt).toEqual(
			startedAt,
		);
	});

	it("names an emitted event from the injected random source", async () => {
		await flume.emit("user.created", "payload");

		expect(Envelope.parse(broker.published[0].body).id).toMatchObject({
			producer: "billing",
			value: "fake-id-1",
		});
	});

	it("starts consuming a registered subscription", async () => {
		const handler = new RecordingHandler();
		flume.on("user.created", "send-welcome", handler);

		await flume.start();

		expect(
			broker.isConsuming(
				billingSubscription("user.created", "send-welcome", handler),
			),
		).toBe(true);
	});

	it("stops consuming when stopped", async () => {
		const handler = new RecordingHandler();
		flume.on("user.created", "send-welcome", handler);
		await flume.start();

		await flume.stop();

		expect(
			broker.isConsuming(
				billingSubscription("user.created", "send-welcome", handler),
			),
		).toBe(false);
	});

	it("delivers under the namespace kept apart from the subscription name", async () => {
		const handler = new RecordingHandler();
		flume.on("user.created", "send-welcome", handler);
		await flume.start();
		await flume.emit("user.created", new JsonRecord([["id", 1]]));

		await broker.deliverFresh(
			billingSubscription("user.created", "send-welcome", handler),
			{ id: "1", body: broker.published[0].body },
		);

		expect(handler.payloads()).toEqual([{ id: 1 }]);
	});

	it("jitters a failed delivery's retry from the injected random source", async () => {
		const handler = new RecordingHandler();
		handler.shouldFail = true;
		flume.on("orders", "charge", handler);
		await flume.start();
		await flume.emit("orders", "one");

		const msg = await broker.deliverFresh(
			billingSubscription(
				"orders",
				"charge",
				handler,
				new RetryPolicy({ maxAttempts: 5 }),
			),
			{ id: "1", body: broker.published[0].body },
		);

		expect(msg.retryDelayMs).toBe(500);
	});

	it("allows the same name on different topics", async () => {
		const handler = new RecordingHandler();
		flume.on("user.created", "send-welcome", handler);
		flume.on("user.deleted", "send-welcome", handler);

		await flume.start();

		expect(
			broker.isConsuming(
				billingSubscription("user.deleted", "send-welcome", handler),
			),
		).toBe(true);
	});

	it("keeps the numeric retry limit when a caller mutates or overrides its policy", async () => {
		class NeverExhausted extends RetryPolicy {
			override exhaustedBy() {
				return false;
			}
		}
		const retry = new NeverExhausted({ maxAttempts: 1 });
		const handler = new RecordingHandler();
		flume.on("orders", "charge", handler, { retry });
		const sub = billingSubscription("orders", "charge", handler, retry);
		Object.assign(retry, { maxAttempts: 9 });
		await flume.start();
		await flume.emit("orders", "one");

		const msg = await broker.redeliver(sub, {
			id: "2",
			body: broker.published[0].body,
			count: 2,
		});

		expect(msg.acked).toBe(true);
		expect(handler.events).toHaveLength(0);
		expect(broker.publishedTo(sub.parkingTopic())).toHaveLength(1);
	});

	describe("when registering", () => {
		it("rejects two subscriptions with the same topic and name", () => {
			flume.on("user.created", "send-welcome", new RecordingHandler());

			const again = () =>
				flume.on("user.created", "send-welcome", new RecordingHandler());

			expect(again).toThrow(DuplicateSubscriptionError);
		});

		it("refuses a function where a handler object is required", () => {
			const handle = async () => {};
			const callable = Object.assign(handle, { handle });

			const register = () => flume.on("user.created", "send-welcome", callable);

			expect(register).toThrow(InvalidFlumeConfigurationError);
		});
	});

	describe("when emitting", () => {
		it.each([
			"*",
			">",
			"orders:dead:billing",
			"flume:redriven:orders",
			"orders.redrive.request",
		])("refuses the reserved or wildcard destination %s", async (topic) => {
			const emitted = flume.emit(topic, "payload");

			expect(await rejectionOf(emitted)).toBeInstanceOf(
				InvalidFlumeConfigurationError,
			);
			expect(broker.published).toHaveLength(0);
		});
	});

	describe("without a clock or random source", () => {
		let defaulted: Flume;

		beforeEach(() => {
			defaulted = new Flume({
				namespace: "billing",
				broker,
				codec: new JsonCodec(),
				probe: new FakeProbe(),
			});
		});

		afterEach(() => defaulted.stop());

		it("stamps an event from the system clock", async () => {
			const before = new SystemClock().now();

			await defaulted.emit("user.created", "payload");

			const { dispatchedAt } = Envelope.parse(broker.published[0].body);
			expect(dispatchedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
			expect(dispatchedAt.getTime()).toBeLessThanOrEqual(
				new SystemClock().now().getTime(),
			);
		});

		it("names an event with a random UUID from the system random source", async () => {
			await defaulted.emit("user.created", "payload");

			expect(Envelope.parse(broker.published[0].body).id.value).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
			);
		});
	});
});
