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
	SubscriptionAddress,
	SweepRefusedError,
	Topic,
} from "../index";
import { FakeClock } from "../testing/fake-clock";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { ThrowingProbe } from "../testing/throwing-probe";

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
		reason: "failed",
	};
	const members: Record<keyof Probe, Member> = {
		handlerInvoked: {
			call: (target, msg) => target.handlerInvoked(sub, msg),
			recorded: (delegate) => delegate.handlerInvocations,
		},
		settlementFailed: {
			call: (target, msg) =>
				target.settlementFailed(sub, msg, new Error("boom"), "nack", true),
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
		topologyDrift: {
			call: (target) =>
				target.topologyDrift({
					topic: topic.name,
					field: "max_msgs",
					declared: -1,
					actual: 1_000,
				}),
			recorded: (delegate) => delegate.topologyDrifts,
		},
		topologyRereadFailed: {
			call: (target) =>
				target.topologyRereadFailed(
					{ topic: topic.name },
					new Error("connection reset"),
				),
			recorded: (delegate) => delegate.topologyRereadFailures,
		},
		readFailed: {
			call: (target) => target.readFailed(sub, new Error("LOADING")),
			recorded: (delegate) => delegate.readFailedCalls,
		},
		sweepFailed: {
			call: (target) => target.sweepFailed(topic, new Error("NOPERM XTRIM")),
			recorded: (delegate) => delegate.sweepFailedCalls,
		},
		gap: {
			call: (target) =>
				target.gap({
					subscription: new SubscriptionAddress(sub),
					cause: "removed-while-pending",
					count: 2,
					bound: "exact",
				}),
			recorded: (delegate) => delegate.gapCalls,
		},
		parkedExpired: {
			call: (target) =>
				target.parkedExpired({
					subscription: new SubscriptionAddress(sub),
					count: 2,
					bound: "exact",
				}),
			recorded: (delegate) => delegate.parkedExpiredCalls,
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
		parked: {
			call: (target, msg) => target.parked(sub, msg, "exhausted"),
			recorded: (delegate) => delegate.parkedCalls,
		},
		dropped: {
			call: (target, msg) => target.dropped(sub, msg, "exhausted"),
			recorded: (delegate) => delegate.droppedCalls,
		},
		parkFailed: {
			call: (target, msg) => target.parkFailed(sub, msg, new Error("boom")),
			recorded: (delegate) => delegate.parkFailedCalls,
		},
	};
	let delegate: FakeProbe;
	let probe: GuardedProbe;

	beforeEach(() => {
		delegate = new FakeProbe();
		probe = new GuardedProbe(delegate);
	});

	async function message() {
		const broker = new FakeServer().connect({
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

	it("reports metadata without handing the probe authority over delivery", async () => {
		const delivery = await message();

		probe.processed(sub, delivery, timing);

		const observation = delegate.processedCalls[0];
		expect(observation.msg).not.toHaveProperty("ack");
		expect(observation.msg).not.toHaveProperty("nack");
		expect(observation.msg).not.toHaveProperty("body");
		expect(observation.sub).not.toHaveProperty("handler");
	});

	it("reports immutable metadata", async () => {
		const delivery = await message();

		probe.processed(sub, delivery, timing);

		const observation = delegate.processedCalls[0];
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
		[
			"an object shaped like an error",
			{ name: "Fault", message: "unavailable" },
		],
	])(
		"keeps a thrown object outside the failure observation: %s",
		async (_, thrown) => {
			const delivery = await message();

			probe.failed(sub, delivery, thrown ?? delivery);

			expect(delegate.failedCalls[0].error).toEqual({
				name: "ThrownValue",
				message: "Non-Error object thrown",
			});
		},
	);

	it("retains a thrown string as the failure message", async () => {
		const delivery = await message();

		probe.failed(sub, delivery, "storage unavailable");

		expect(delegate.failedCalls[0].error.message).toBe("storage unavailable");
	});

	it("observes a sweep step the broker refused with the refusal's reason", () => {
		probe.sweepFailed(topic, new SweepRefusedError("permission"));

		expect(delegate.sweepFailedCalls[0].error).toEqual({
			name: "SweepRefusedError",
			message: "sweep refused: permission",
			reason: "permission",
		});
	});

	it("observes any other failed sweep step with no reason", () => {
		probe.sweepFailed(topic, new Error("connection lost"));

		expect(delegate.sweepFailedCalls[0].error).toEqual({
			name: "Error",
			message: "connection lost",
		});
	});

	it("observes a publish failure as its class, cause and message", () => {
		probe.publishFailed(
			topic,
			new PublishRefusedError("disconnected", eventId),
		);

		expect(delegate.publishFailedCalls[0].failure).toEqual({
			name: "PublishRefusedError",
			reason: "disconnected",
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
	])("gives %s observers frozen topic metadata", (_, observe) => {
		expect(Object.isFrozen(observe())).toBe(true);
	});
});
