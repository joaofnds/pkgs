import { beforeEach, describe, expect, it } from "bun:test";
import {
	type ConsumerEndObservation,
	DeliveryMode,
	GuardedProbe,
	RetryPolicy,
	Subscription,
	Topic,
} from "../index";
import { ThrowingProbe } from "../test-support/throwing-probe";
import { FakeBroker } from "../testing/fake-broker";
import { FakeProbe } from "../testing/fake-probe";
import { RecordingHandler } from "../testing/recording-handler";

describe(GuardedProbe, () => {
	const topic = new Topic("user.created");
	const timing = { handlerDurationMs: 5, endToEndLatencyMs: 12 };
	const sub = new Subscription({
		topic,
		name: "send-email",
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery: DeliveryMode.Competing,
	});
	let delegate: FakeProbe;
	let probe: GuardedProbe;

	beforeEach(() => {
		delegate = new FakeProbe();
		probe = new GuardedProbe(delegate);
	});

	async function message() {
		const broker = new FakeBroker();
		await broker.consume(sub, async () => {});
		return broker.deliverFresh(sub, { id: "1", body: new Uint8Array() });
	}

	it("distinguishes native settlement failures at the same position across two generations", async () => {
		for (const generation of ["blue", "green"]) {
			const msg = Object.assign(await message(), {
				provenance: { generation, position: "1" },
			});
			probe.ackFailed(sub, msg, new Error("reply lost"), true);
			msg.provenance.generation = "changed";
		}
		expect(delegate.ackFailedCalls.map(({ msg }) => msg.provenance)).toEqual([
			{ generation: "blue", position: "1" },
			{ generation: "green", position: "1" },
		]);
	});

	it("forwards every call to the delegate", async () => {
		const msg = await message();

		probe.dispatched(topic);
		probe.processed(sub, msg, timing);
		probe.failed(sub, msg, new Error("boom"));
		probe.ackFailed(sub, msg, new Error("boom"));
		probe.deadLettered(sub, msg);

		expect(delegate.dispatchedTopics).toHaveLength(1);
		expect(delegate.processedCalls).toHaveLength(1);
		expect(delegate.failedCalls).toHaveLength(1);
		expect(delegate.ackFailedCalls).toHaveLength(1);
		expect(delegate.deadLetteredCalls).toHaveLength(1);
	});

	it("identifies which delivery mode ended for two registrations with the same name", () => {
		const ended: ConsumerEndObservation[] = [];
		const observer = new GuardedProbe(
			Object.assign(delegate, {
				consumerEnded: (event: ConsumerEndObservation) => ended.push(event),
			}),
		);
		const broadcast = new Subscription({
			...sub,
			delivery: DeliveryMode.Broadcast,
		});
		const failure = {
			status: "terminal",
			scope: "subscription",
			reason: "refused",
		} as const;

		observer.consumerEnded(failure, sub);
		observer.consumerEnded(failure, broadcast);

		expect(ended.map((event) => event.delivery)).toEqual([
			DeliveryMode.Competing,
			DeliveryMode.Broadcast,
		]);
	});

	it("swallows errors thrown by the delegate", async () => {
		const throwing = new GuardedProbe(new ThrowingProbe());
		const msg = await message();

		expect(() => throwing.dispatched(topic)).not.toThrow();
		expect(() => throwing.processed(sub, msg, timing)).not.toThrow();
		expect(() => throwing.failed(sub, msg, new Error("boom"))).not.toThrow();
		expect(() => throwing.ackFailed(sub, msg, new Error("boom"))).not.toThrow();
		expect(() => throwing.deadLettered(sub, msg)).not.toThrow();
	});

	it("reports immutable metadata without handing the probe authority over delivery", async () => {
		const delivery = await message();

		probe.processed(sub, delivery, timing);

		const observation = delegate.processedCalls[0];
		expect(observation.msg).not.toHaveProperty("ack");
		expect(observation.msg).not.toHaveProperty("nack");
		expect(observation.msg).not.toHaveProperty("body");
		expect(observation.sub).not.toHaveProperty("handler");
		expect(Object.isFrozen(observation.msg)).toBe(true);
		expect(Object.isFrozen(observation.sub)).toBe(true);
		expect(Object.isFrozen(observation.timing)).toBe(true);
	});

	it("contains a rejected async callback after returning to the caller", async () => {
		const rejecting = new GuardedProbe(
			Object.assign(new FakeProbe(), {
				dispatched: async () => {
					throw new Error("telemetry unavailable");
				},
			}),
		);

		rejecting.dispatched(topic);
		await new Promise<void>((resolve) => setImmediate(resolve));
	});

	it("contains a thenable rejection returned by a JavaScript callback", async () => {
		const observed = Promise.withResolvers<void>();
		const probe = new GuardedProbe(
			Object.assign(new FakeProbe(), {
				dispatched: () => ({
					// biome-ignore lint/suspicious/noThenProperty: this test exercises JavaScript thenable assimilation.
					then(_resolve: unknown, reject: (cause: Error) => void) {
						reject(new Error("telemetry unavailable"));
						observed.resolve();
					},
				}),
			}),
		);

		probe.dispatched(topic);
		await observed.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
	});

	it("keeps a handler's thrown object outside the failure observation", async () => {
		const delivery = await message();
		probe.failed(sub, delivery, delivery);

		expect(delegate.failedCalls[0].error).toEqual({
			name: "ThrownValue",
			message: "Non-Error object thrown",
		});
		expect(Object.isFrozen(delegate.failedCalls[0].error)).toBe(true);
	});

	it("retains a thrown string as the failure message", async () => {
		const delivery = await message();
		probe.failed(sub, delivery, "storage unavailable");

		expect(delegate.failedCalls[0].error.message).toBe("storage unavailable");
	});
	it("preserves failure metadata passed through a second observer", () => {
		probe.dispatchFailed(topic, new TypeError("unavailable"));
		probe.dispatchFailed(topic, delegate.dispatchFailedCalls[0].error);

		expect(delegate.dispatchFailedCalls[1].error).toEqual({
			name: "TypeError",
			message: "unavailable",
		});
	});
	it("gives publish observers detached topic metadata", () => {
		probe.dispatched(topic);
		probe.dispatchFailed(topic, new Error("offline"));
		for (const value of [
			delegate.dispatchedTopics[0],
			delegate.dispatchFailedCalls[0].topic,
		]) {
			expect(value).toEqual({ name: topic.name });
			expect(value).not.toBe(topic);
			expect(Object.isFrozen(value)).toBe(true);
		}
	});
});
