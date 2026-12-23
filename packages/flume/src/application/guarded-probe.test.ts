import { beforeEach, describe, expect, it } from "bun:test";
import { runInNewContext } from "node:vm";
import {
	type ConsumerFailure,
	DeliveryMode,
	EventId,
	type Probe,
	PublishRefusedError,
	RetryPolicy,
	Subscription,
	SubscriptionAddress,
	SweepRefusedError,
	Topic,
} from "../index";
import { consume } from "../testing/consume";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { ThrowingProbe } from "../testing/throwing-probe";
import { AttemptReport, GuardedProbe } from "./guarded-probe";

interface Member {
	call(target: GuardedProbe, attempt: AttemptReport): void;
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
		subscriptionEnded: {
			call: (target) => target.subscriptionEnded(failure, sub),
			recorded: (delegate) => delegate.subscriptionEndings,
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
		handled: {
			call: (target, attempt) => target.handled(attempt, timing),
			recorded: (delegate) => delegate.handledCalls,
		},
		failed: {
			call: (target, attempt) => target.failed(attempt, new Error("boom")),
			recorded: (delegate) => delegate.failedCalls,
		},
		ackFailed: {
			call: (target, attempt) => target.ackFailed(attempt, new Error("boom")),
			recorded: (delegate) => delegate.ackFailedCalls,
		},
		parked: {
			call: (target, attempt) => target.parked(attempt, "exhausted"),
			recorded: (delegate) => delegate.parkedCalls,
		},
		dropped: {
			call: (target, attempt) => target.dropped(attempt, "exhausted"),
			recorded: (delegate) => delegate.droppedCalls,
		},
		parkFailed: {
			call: (target, attempt) => target.parkFailed(attempt, new Error("boom")),
			recorded: (delegate) => delegate.parkFailedCalls,
		},
	};
	let delegate: FakeProbe;
	let probe: GuardedProbe;

	beforeEach(() => {
		delegate = new FakeProbe();
		probe = new GuardedProbe(delegate);
	});

	async function attempt(): Promise<AttemptReport> {
		const broker = new FakeServer().connect({
			id: "0000000000000001",
			clock: new FakeClock(),
			random: new FakeRandom(),
		});

		await broker.connect(new AbortController().signal);
		await consume(broker, sub, async () => {});
		const msg = await broker.deliverFresh(sub, {
			id: "1",
			body: new Uint8Array(),
		});

		return { sub, msg, handlerInvoked: true };
	}

	it.each(["nack", "extend"] as const)(
		"reports a failed %s as a failed settlement at that stage",
		async (stage) => {
			const delivered = await attempt();

			probe.settlementFailed(delivered, new Error("reply lost"), stage);

			expect(
				delegate.ackFailedCalls.map((call) => ({
					stage: call.msg.stage,
					error: call.error.message,
				})),
			).toEqual([{ stage, error: "reply lost" }]);
		},
	);

	it.each(Object.entries(members))(
		"forwards %s to the delegate",
		async (_, { call, recorded }) => {
			const delivered = await attempt();

			call(probe, delivered);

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

		probe.subscriptionEnded(failure, sub);
		probe.subscriptionEnded(failure, broadcast);

		expect(delegate.subscriptionEndings.map((event) => event.delivery)).toEqual(
			[DeliveryMode.Competing, DeliveryMode.Broadcast],
		);
	});

	it("reports an ended subscription's cause", () => {
		probe.subscriptionEnded(
			{ status: "terminal", reason: "failed", cause: new Error("reset") },
			sub,
		);

		expect(delegate.subscriptionEndings[0].cause).toEqual({
			name: "Error",
			message: "reset",
			stack: expect.any(String),
		});
	});

	it("reports no cause for a subscription that ended without one", () => {
		probe.subscriptionEnded({ status: "terminal", reason: "retired" }, sub);

		expect(delegate.subscriptionEndings[0]).not.toHaveProperty("cause");
	});

	it.each(Object.entries(members))(
		"swallows an error the delegate throws from %s",
		async (_, { call }) => {
			const throwing = new GuardedProbe(new ThrowingProbe());
			const delivered = await attempt();

			expect(() => call(throwing, delivered)).not.toThrow();
		},
	);

	it("reports metadata without handing the probe authority over delivery", async () => {
		const delivered = await attempt();

		probe.handled(delivered, timing);

		const observation = delegate.handledCalls[0];

		expect(observation.msg).not.toHaveProperty("ack");
		expect(observation.msg).not.toHaveProperty("nack");
		expect(observation.msg).not.toHaveProperty("body");
		expect(observation.sub).not.toHaveProperty("handler");
	});

	it("reports immutable metadata", async () => {
		const delivered = await attempt();

		probe.handled(delivered, timing);

		const observation = delegate.handledCalls[0];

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
			const delivered = await attempt();

			probe.failed(delivered, thrown ?? delivered.msg);

			expect(delegate.failedCalls[0].error).toEqual({
				name: "ThrownValue",
				message: "Non-Error object thrown",
			});
		},
	);

	it("retains a thrown string as the failure message", async () => {
		probe.failed(await attempt(), "storage unavailable");

		expect(delegate.failedCalls[0].error.message).toBe("storage unavailable");
	});

	it("observes a sweep step the broker refused with the refusal's reason", () => {
		probe.sweepFailed(topic, new SweepRefusedError("permission"));

		expect(delegate.sweepFailedCalls[0].error).toEqual({
			name: "SweepRefusedError",
			message: "sweep refused: permission",
			stack: expect.any(String),
			reason: "permission",
		});
	});

	it("observes any other failed sweep step with no reason", () => {
		probe.sweepFailed(topic, new Error("connection lost"));

		expect(delegate.sweepFailedCalls[0].error).toEqual({
			name: "Error",
			message: "connection lost",
			stack: expect.any(String),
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
