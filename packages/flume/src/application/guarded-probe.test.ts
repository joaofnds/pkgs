import { beforeEach, describe, expect, it } from "bun:test";
import { runInNewContext } from "node:vm";
import {
	type ConsumerFailure,
	DeliveryMode,
	EventId,
	type Probe,
	PublishRefusedError,
	SubscriptionAddress,
	SweepRefusedError,
	Topic,
} from "../index";
import { AnsweringProbe } from "../test-support/answering-probe";
import { billingSubscription } from "../test-support/billing-subscription";
import { deliveredTo } from "../test-support/delivered-to";
import { FakeProbe } from "../testing/fake-probe";
import { ThrowingProbe } from "../testing/throwing-probe";
import { ObservedDelivery } from "./delivery-probe";
import { GuardedProbe } from "./guarded-probe";

interface Member {
	call(target: GuardedProbe, delivered: ObservedDelivery): void;
	recorded(delegate: FakeProbe): readonly unknown[];
}

describe(GuardedProbe, () => {
	const topic = new Topic("user.created");
	const eventId = new EventId({ producer: "billing", value: "order-42" });
	const timing = { handlerDurationMs: 5, endToEndLatencyMs: 12 };
	const sub = billingSubscription({ topic: topic.name, name: "send-email" });
	const failure: ConsumerFailure = {
		status: "terminal",
		reason: "failed",
	};
	const members: Record<keyof Probe, Member> = {
		subscriptionEnded: {
			call: (target) => target.subscriptionEnded(sub, failure),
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
			call: (target, delivered) => target.delivery(delivered).handled(timing),
			recorded: (delegate) => delegate.handledCalls,
		},
		failed: {
			call: (target, delivered) =>
				target.delivery(delivered).failed(new Error("boom"), "handler"),
			recorded: (delegate) => delegate.failedCalls,
		},
		ackFailed: {
			call: (target, delivered) =>
				target.delivery(delivered).settlementFailed(new Error("boom"), "ack"),
			recorded: (delegate) => delegate.ackFailedCalls,
		},
		parked: {
			call: (target, delivered) =>
				target.delivery(delivered).parked("exhausted"),
			recorded: (delegate) => delegate.parkedCalls,
		},
		dropped: {
			call: (target, delivered) =>
				target.delivery(delivered).dropped("exhausted"),
			recorded: (delegate) => delegate.droppedCalls,
		},
		parkFailed: {
			call: (target, delivered) =>
				target.delivery(delivered).parkFailed(new Error("boom")),
			recorded: (delegate) => delegate.parkFailedCalls,
		},
	};
	let delegate: FakeProbe;
	let probe: GuardedProbe;

	beforeEach(() => {
		delegate = new FakeProbe();
		probe = new GuardedProbe(delegate);
	});

	it.each(["ack", "nack", "extend"] as const)(
		"reports a failed %s as a failed settlement at that stage",
		async (stage) => {
			const delivered = await deliveredTo(sub);

			probe
				.delivery(delivered)
				.settlementFailed(new Error("reply lost"), stage);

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
			const delivered = await deliveredTo(sub);

			call(probe, delivered);

			expect(recorded(delegate)).toHaveLength(1);
		},
	);

	it("identifies which delivery mode ended for two registrations with the same name", () => {
		const broadcast = billingSubscription({
			topic: topic.name,
			name: sub.name,
			delivery: DeliveryMode.Broadcast,
		});
		const failure: ConsumerFailure = {
			status: "terminal",
			reason: "refused",
		};

		probe.subscriptionEnded(sub, failure);
		probe.subscriptionEnded(broadcast, failure);

		expect(delegate.subscriptionEndings.map((event) => event.delivery)).toEqual(
			[DeliveryMode.Competing, DeliveryMode.Broadcast],
		);
	});

	it("reports an ended subscription's cause", () => {
		probe.subscriptionEnded(sub, {
			status: "terminal",
			reason: "failed",
			cause: new Error("reset"),
		});

		expect(delegate.subscriptionEndings[0].cause).toEqual({
			name: "Error",
			message: "reset",
			stack: expect.any(String),
		});
	});

	it("reports no cause for a subscription that ended without one", () => {
		probe.subscriptionEnded(sub, { status: "terminal", reason: "retired" });

		expect(delegate.subscriptionEndings[0]).not.toHaveProperty("cause");
	});

	it.each(Object.entries(members))(
		"swallows an error the delegate throws from %s",
		async (_, { call }) => {
			const throwing = new GuardedProbe(new ThrowingProbe());
			const delivered = await deliveredTo(sub);

			expect(() => call(throwing, delivered)).not.toThrow();
		},
	);

	it("reports metadata without handing the probe authority over delivery", async () => {
		const delivered = await deliveredTo(sub);

		probe.delivery(delivered).handled(timing);

		const observation = delegate.handledCalls[0];

		expect(observation.msg).not.toHaveProperty("ack");
		expect(observation.msg).not.toHaveProperty("nack");
		expect(observation.msg).not.toHaveProperty("body");
		expect(observation.sub).not.toHaveProperty("handler");
	});

	it("reports immutable metadata", async () => {
		const delivered = await deliveredTo(sub);

		probe.delivery(delivered).handled(timing);

		const observation = delegate.handledCalls[0];

		expect(Object.isFrozen(observation.msg)).toBe(true);
		expect(Object.isFrozen(observation.sub)).toBe(true);
		expect(Object.isFrozen(observation.timing)).toBe(true);
	});

	it("contains a rejected async callback after returning to the caller", () => {
		const rejecting = new GuardedProbe(
			new AnsweringProbe(Promise.reject(new Error("telemetry unavailable"))),
		);

		const returned = rejecting.published(topic);

		expect(returned).toBeUndefined();
	});

	it("contains a rejection from a promise of another realm", () => {
		const foreign = runInNewContext(
			"Promise.reject(new Error('telemetry unavailable'))",
		);
		const probe = new GuardedProbe(new AnsweringProbe(foreign));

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
			const delivered = await deliveredTo(sub);

			probe.delivery(delivered).failed(thrown ?? delivered.msg, "handler");

			expect(delegate.failedCalls[0].error).toEqual({
				name: "ThrownValue",
				message: "Non-Error object thrown",
			});
		},
	);

	it("retains a thrown string as the failure message", async () => {
		const delivered = await deliveredTo(sub);

		probe.delivery(delivered).failed("storage unavailable", "handler");

		expect(delegate.failedCalls[0].error.message).toBe("storage unavailable");
	});

	it("observes the sweep steps the broker refused with their names, the reason and each error", () => {
		probe.sweepFailed(
			topic,
			new SweepRefusedError({
				reason: "permission",
				steps: ["trim orders", "trim parking"],
				cause: new AggregateError([
					new Error("NOPERM 1"),
					new Error("NOPERM 2"),
				]),
			}),
		);

		expect(delegate.sweepFailedCalls[0].error).toEqual({
			name: "SweepRefusedError",
			message:
				"sweep refused for permission: trim orders, trim parking (AggregateError: NOPERM 1, NOPERM 2)",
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
