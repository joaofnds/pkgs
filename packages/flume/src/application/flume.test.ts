import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	DuplicateSubscriptionError,
	Envelope,
	Flume,
	InvalidFlumeConfigurationError,
	JsonCodec,
	JsonRecord,
	RetryPolicy,
	Subscription,
	Topic,
} from "../index";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	let broker: FakeBroker;
	let flume: Flume;

	beforeEach(() => {
		broker = new FakeBroker();
		flume = new Flume({
			namespace: "billing",
			broker,
			codec: new JsonCodec(),
			clock: new FakeClock(),
			probe: new FakeProbe(),
			retryTime: { now: () => 0, random: () => 0.5 },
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

	it("rejects two subscriptions with the same topic and name", () => {
		flume.on("user.created", "send-welcome", new RecordingHandler());

		expect(() =>
			flume.on("user.created", "send-welcome", new RecordingHandler()),
		).toThrow(DuplicateSubscriptionError);
	});

	it.each([
		"*",
		">",
		"orders:dead:billing",
		"flume:redriven:orders",
		"orders.redrive.request",
	])("refuses the reserved or wildcard destination %s", async (topic) => {
		await expect(flume.emit(topic, "payload")).rejects.toThrow(
			InvalidFlumeConfigurationError,
		);
		expect(broker.published).toHaveLength(0);
	});

	it("refuses a function where a handler object is required", () => {
		const handle = async () => {};
		const callable = Object.assign(handle, { handle });

		expect(() => flume.on("user.created", "send-welcome", callable)).toThrow(
			InvalidFlumeConfigurationError,
		);
	});

	it.each(["retry", "delivery"])("rejects explicit null for %s", (key) => {
		expect(() =>
			flume.on("jobs", "work", new RecordingHandler(), { [key]: null }),
		).toThrow(InvalidFlumeConfigurationError);
	});

	it("rejects unsupported registration options", () => {
		expect(() =>
			flume.on("jobs", "work", new RecordingHandler(), {
				execuiton: { slots: 1 },
			} as never),
		).toThrow(InvalidFlumeConfigurationError);
	});

	it("allows the same name on different topics", () => {
		flume.on("user.created", "send-welcome", new RecordingHandler());

		expect(() =>
			flume.on("user.deleted", "send-welcome", new RecordingHandler()),
		).not.toThrow();
	});

	it("keeps the namespace separate from the subscription name", async () => {
		const handler = new RecordingHandler();
		flume.on("user.created", "send-welcome", handler);
		await flume.start();
		const namespaced = new Subscription({
			topic: new Topic("user.created"),
			namespace: "billing",
			name: "send-welcome",
			handler,
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Competing,
		});

		await flume.emit("user.created", new JsonRecord([["id", 1]]));
		await broker.deliverFresh(namespaced, {
			id: "1",
			body: broker.published[0].body,
		});

		expect(handler.payloads()).toEqual([{ id: 1 }]);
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
		const sub = new Subscription({
			topic: new Topic("orders"),
			namespace: "billing",
			name: "charge",
			handler,
			retry,
			delivery: DeliveryMode.Competing,
		});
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

	it("starts and stops without error", async () => {
		flume.on("user.created", "send-welcome", new RecordingHandler());

		await expect(flume.start()).resolves.toBeUndefined();
		await expect(flume.stop()).resolves.toBeUndefined();
	});
});
