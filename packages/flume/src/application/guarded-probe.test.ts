import { beforeEach, describe, expect, it } from "bun:test";
import { runInNewContext } from "node:vm";
import {
	type ConsumerFailure,
	DeliveryMode,
	EventId,
	GuardedProbe,
	type Probe,
	PublishRefusedError,
	RetryPolicy,
	Subscription,
	Topic,
} from "../index";
import { ThrowingProbe } from "../test-support/throwing-probe";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { RecordingHandler } from "../testing/recording-handler";

interface Member {
	call(target: GuardedProbe, msg: FakeDeliveredMessage): void;
	recorded(delegate: FakeProbe): readonly unknown[];
}

describe(GuardedProbe, () => {
	const topic = new Topic("user.created");
	const eventId = new EventId({ producer: "billing", value: "order-42" });
	const timing = { handlerDurationMs: 5, endToEndLatencyMs: 12 };
	const sub = new Subscription({
		topic,
		namespace: "billing",
		name: "send-email",
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery: DeliveryMode.Competing,
	});
	const failure: ConsumerFailure = {
		status: "terminal",
		scope: "subscription",
		reason: "failed",
	};
	const members: Record<keyof Probe, Member> = {
		handlerInvoked: {
			call: (target, msg) => target.handlerInvoked(sub, msg),
			recorded: (delegate) => delegate.handlerInvocations,
		},
		retryFallback: {
			call: (target) => target.retryFallback(sub, "hook-threw"),
			recorded: (delegate) => delegate.retryFallbacks,
		},
		settlementFailed: {
			call: (target, msg) =>
				target.settlementFailed(sub, msg, new Error("boom"), "park", true),
			recorded: (delegate) => delegate.settlementFailedCalls,
		},
		consumerEnded: {
			call: (target) => target.consumerEnded(failure, sub),
			recorded: (delegate) => delegate.consumerEndings,
		},
		policyFailed: {
			call: (target) => target.policyFailed(new Error("boom")),
			recorded: (delegate) => delegate.policyFailures,
		},
		published: {
			call: (target) => target.published(topic),
			recorded: (delegate) => delegate.publishedTopics,
		},
		publishFailed: {
			call: (target) =>
				target.publishFailed(
					topic,
					new PublishRefusedError("disconnected", eventId),
				),
			recorded: (delegate) => delegate.publishFailedCalls,
		},
		processed: {
			call: (target, msg) => target.processed(sub, msg, timing),
			recorded: (delegate) => delegate.processedCalls,
		},
		failed: {
			call: (target, msg) => target.failed(sub, msg, new Error("boom")),
			recorded: (delegate) => delegate.failedCalls,
		},
		ackFailed: {
			call: (target, msg) => target.ackFailed(sub, msg, new Error("boom")),
			recorded: (delegate) => delegate.ackFailedCalls,
		},
		deadLettered: {
			call: (target, msg) => target.deadLettered(sub, msg),
			recorded: (delegate) => delegate.deadLetteredCalls,
		},
	};
	let delegate: FakeProbe;
	let probe: GuardedProbe;

	beforeEach(() => {
		delegate = new FakeProbe();
		probe = new GuardedProbe(delegate);
	});

	async function message() {
		const broker = new FakeBroker();
		broker.attach({
			id: "0000000000000001",
			clock: new FakeClock(),
			random: new FakeRandom(),
		});
		await broker.consume(sub, async () => {});
		return broker.deliverFresh(sub, { id: "1", body: new Uint8Array() });
	}

	it("reports the native position a settlement failure had when it was observed", async () => {
		const msg = Object.assign(await message(), {
			provenance: { position: "1" },
		});

		probe.ackFailed(sub, msg, new Error("reply lost"), true);
		msg.provenance.position = "changed";

		expect(delegate.ackFailedCalls[0].msg.provenance).toEqual({
			position: "1",
		});
	});

	it.each(Object.entries(members))(
		"forwards %s to the delegate",
		async (_, { call, recorded }) => {
			const msg = await message();

			call(probe, msg);

			expect(recorded(delegate)).toHaveLength(1);
		},
	);

	it("identifies which delivery mode ended for two registrations with the same name", () => {
		const broadcast = new Subscription({
			...sub,
			delivery: DeliveryMode.Broadcast,
		});
		const failure: ConsumerFailure = {
			status: "terminal",
			scope: "subscription",
			reason: "refused",
		};

		probe.consumerEnded(failure, sub);
		probe.consumerEnded(failure, broadcast);

		expect(delegate.consumerEndings.map((event) => event.delivery)).toEqual([
			DeliveryMode.Competing,
			DeliveryMode.Broadcast,
		]);
	});

	it.each(Object.entries(members))(
		"swallows an error the delegate throws from %s",
		async (_, { call }) => {
			const throwing = new GuardedProbe(new ThrowingProbe());
			const msg = await message();

			expect(() => call(throwing, msg)).not.toThrow();
		},
	);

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

	it("contains a rejected async callback after returning to the caller", () => {
		const rejecting = new GuardedProbe(
			Object.assign(new FakeProbe(), {
				published: async () => {
					throw new Error("telemetry unavailable");
				},
			}),
		);

		const returned = rejecting.published(topic);

		expect(returned).toBeUndefined();
	});

	it("contains a rejection from a promise of another realm", () => {
		const foreign = runInNewContext(
			"Promise.reject(new Error('telemetry unavailable'))",
		);
		const probe = new GuardedProbe(
			Object.assign(new FakeProbe(), { published: () => foreign }),
		);

		probe.published(topic);

		expect(foreign).not.toBeInstanceOf(Promise);
	});

	it.each([
		["a delivery", undefined],
		["an object whose name is not text", { name: 7, message: "unavailable" }],
		["an object whose message is not text", { name: "Fault", message: 7 }],
	])(
		"keeps a thrown object outside the failure observation: %s",
		async (_, thrown) => {
			const delivery = await message();

			probe.failed(sub, delivery, thrown ?? delivery);

			expect(delegate.failedCalls[0].error).toEqual({
				name: "ThrownValue",
				message: "Non-Error object thrown",
			});
			expect(Object.isFrozen(delegate.failedCalls[0].error)).toBe(true);
		},
	);

	it("retains a thrown string as the failure message", async () => {
		const delivery = await message();

		probe.failed(sub, delivery, "storage unavailable");

		expect(delegate.failedCalls[0].error.message).toBe("storage unavailable");
	});

	it("preserves failure metadata passed through a second observer", async () => {
		const delivery = await message();
		probe.failed(sub, delivery, new TypeError("unavailable"));

		probe.failed(sub, delivery, delegate.failedCalls[0].error);

		expect(delegate.failedCalls[1].error).toEqual({
			name: "TypeError",
			message: "unavailable",
		});
	});

	it("observes a publish failure as its class, cause and message", () => {
		probe.publishFailed(
			topic,
			new PublishRefusedError("disconnected", eventId),
		);

		expect(delegate.publishFailedCalls[0].failure).toEqual({
			name: "PublishRefusedError",
			cause: "disconnected",
			message: "publish refused: disconnected",
		});
	});

	it.each([
		[
			"published",
			() => {
				probe.published(topic);
				return delegate.publishedTopics[0];
			},
		],
		[
			"publishFailed",
			() => {
				probe.publishFailed(
					topic,
					new PublishRefusedError("disconnected", eventId),
				);
				return delegate.publishFailedCalls[0].topic;
			},
		],
	])("gives %s observers detached topic metadata", (_, observe) => {
		const value = observe();

		expect(value).toEqual({ name: topic.name });
		expect(value).not.toBe(topic);
		expect(Object.isFrozen(value)).toBe(true);
	});
});
