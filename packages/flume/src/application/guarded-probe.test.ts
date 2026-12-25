import { beforeEach, describe, expect, it } from "bun:test";
import { runInNewContext } from "node:vm";
import { SubscriptionAddress, SweepRefusedError } from "../adapter";
import {
	type ConsumerFailure,
	DeliveryMode,
	EventId,
	type Probe,
	PublishRefusedError,
	Topic,
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "../index";
import { AnsweringProbe } from "../test-support/answering-probe";
import { billingSubscription } from "../test-support/billing-subscription";
import { deliveredTo } from "../test-support/delivered-to";
import { observedFailure } from "../test-support/observed-failure";
import { FakeProbe } from "../testing/fake-probe";
import { ThrowingProbe } from "../testing/throwing-probe";
import { ObservedDelivery } from "./delivery-probe";
import { GuardedProbe } from "./guarded-probe";
import { positionRefused } from "./subscription-wait";

interface Member {
	call(target: GuardedProbe, delivered: ObservedDelivery): void;
	recorded(delegate: FakeProbe): readonly unknown[];
	readonly expected: unknown;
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
	const address = {
		topic: topic.name,
		namespace: "billing",
		subscription: "send-email",
	};
	const source = { ...address, delivery: DeliveryMode.Competing };
	const observedDelivery = {
		topic: topic.name,
		messageId: "1",
		deliveryCount: 1,
		handlerInvoked: false,
	};
	const boom = observedFailure({ name: "Error", message: "boom" });
	const members: Record<keyof Probe, Member> = {
		subscriptionWaiting: {
			call: (target) =>
				target.subscriptionWaiting(
					sub,
					positionRefused(new TopologyWriteRefusedError("memory")),
				),
			recorded: (delegate) => delegate.subscriptionWaitingCalls,
			expected: {
				...source,
				reason: "position-refused",
				cause: observedFailure(new TopologyWriteRefusedError("memory")),
			},
		},
		subscriptionEnded: {
			call: (target) => target.subscriptionEnded(sub, failure),
			recorded: (delegate) => delegate.subscriptionEndedCalls,
			expected: { ...source, reason: "failed" },
		},
		topologyDrift: {
			call: (target) =>
				target.topologyDrift({
					topic: topic.name,
					field: "max_msgs",
					declared: -1,
					actual: 1_000,
				}),
			recorded: (delegate) => delegate.topologyDriftCalls,
			expected: {
				topic: topic.name,
				field: "max_msgs",
				declared: -1,
				actual: 1_000,
			},
		},
		topologyRereadFailed: {
			call: (target) =>
				target.topologyRereadFailed(
					{ topic: topic.name },
					new Error("connection reset"),
				),
			recorded: (delegate) => delegate.topologyRereadFailedCalls,
			expected: {
				topic: topic.name,
				cause: observedFailure({ name: "Error", message: "connection reset" }),
			},
		},
		readFailed: {
			call: (target) => target.readFailed(sub, new Error("LOADING")),
			recorded: (delegate) => delegate.readFailedCalls,
			expected: {
				sub: source,
				error: observedFailure({ name: "Error", message: "LOADING" }),
			},
		},
		sweepFailed: {
			call: (target) => target.sweepFailed(topic, new Error("NOPERM XTRIM")),
			recorded: (delegate) => delegate.sweepFailedCalls,
			expected: {
				topic: { name: topic.name },
				error: observedFailure({ name: "Error", message: "NOPERM XTRIM" }),
			},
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
			expected: {
				...address,
				cause: "removed-while-pending",
				count: 2,
				bound: "exact",
			},
		},
		parkedExpired: {
			call: (target) =>
				target.parkedExpired({
					subscription: new SubscriptionAddress(sub),
					count: 2,
					bound: "exact",
				}),
			recorded: (delegate) => delegate.parkedExpiredCalls,
			expected: { ...address, count: 2, bound: "exact" },
		},
		published: {
			call: (target) => target.published(topic),
			recorded: (delegate) => delegate.publishedCalls,
			expected: { name: topic.name },
		},
		publishFailed: {
			call: (target) =>
				target.publishFailed(
					topic,
					new PublishRefusedError("disconnected", { topic, eventId }),
				),
			recorded: (delegate) => delegate.publishFailedCalls,
			expected: {
				topic: { name: topic.name },
				failure: {
					name: "PublishRefusedError",
					reason: "disconnected",
					message: expect.any(String),
					eventId: eventId.value,
				},
			},
		},
		handled: {
			call: (target, delivered) => target.delivery(delivered).handled(timing),
			recorded: (delegate) => delegate.handledCalls,
			expected: {
				sub: source,
				msg: { ...observedDelivery, stage: "ack" },
				timing,
			},
		},
		failed: {
			call: (target, delivered) =>
				target.delivery(delivered).failed({
					stage: "handler",
					cause: new Error("boom"),
					handlerDurationMs: 5,
				}),
			recorded: (delegate) => delegate.failedCalls,
			expected: {
				sub: source,
				msg: { ...observedDelivery, stage: "handler" },
				error: { ...boom, handlerDurationMs: 5 },
			},
		},
		ackFailed: {
			call: (target, delivered) =>
				target.delivery(delivered).ackFailed(new Error("boom")),
			recorded: (delegate) => delegate.ackFailedCalls,
			expected: {
				sub: source,
				msg: { ...observedDelivery, stage: "ack" },
				error: boom,
			},
		},
		handBackFailed: {
			call: (target, delivered) =>
				target.delivery(delivered).handBackFailed(new Error("boom")),
			recorded: (delegate) => delegate.handBackFailedCalls,
			expected: {
				sub: source,
				msg: { ...observedDelivery, stage: "nack" },
				error: boom,
			},
		},
		leaseExtensionFailed: {
			call: (target, delivered) =>
				target.delivery(delivered).leaseExtensionFailed(new Error("boom")),
			recorded: (delegate) => delegate.leaseExtensionFailedCalls,
			expected: {
				sub: source,
				msg: { ...observedDelivery, stage: "extend" },
				error: boom,
			},
		},
		parked: {
			call: (target, delivered) =>
				target.delivery(delivered).parked("exhausted"),
			recorded: (delegate) => delegate.parkedCalls,
			expected: {
				sub: source,
				msg: { ...observedDelivery, stage: "park" },
				cause: "exhausted",
			},
		},
		dropped: {
			call: (target, delivered) =>
				target.delivery(delivered).dropped("exhausted"),
			recorded: (delegate) => delegate.droppedCalls,
			expected: {
				sub: source,
				msg: { ...observedDelivery, stage: "drop" },
				cause: "exhausted",
			},
		},
		parkFailed: {
			call: (target, delivered) =>
				target.delivery(delivered).parkFailed(new Error("boom")),
			recorded: (delegate) => delegate.parkFailedCalls,
			expected: {
				sub: source,
				msg: { ...observedDelivery, stage: "park" },
				error: boom,
			},
		},
	};
	const topicReaders: [string, () => unknown][] = [
		[
			"published",
			() => {
				probe.published(topic);
				return delegate.publishedCalls[0];
			},
		],
		[
			"publishFailed",
			() => {
				probe.publishFailed(
					topic,
					new PublishRefusedError("disconnected", { topic, eventId }),
				);
				return delegate.publishFailedCalls[0].topic;
			},
		],
	];
	let delegate: FakeProbe;
	let probe: GuardedProbe;

	beforeEach(() => {
		delegate = new FakeProbe();
		probe = new GuardedProbe(delegate);
	});

	it.each(Object.entries(members))(
		"forwards %s to the delegate",
		async (_, { call, recorded, expected }) => {
			const delivered = await deliveredTo(sub);

			call(probe, delivered);

			expect(recorded(delegate)).toEqual([expected]);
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

		expect(
			delegate.subscriptionEndedCalls.map((event) => event.delivery),
		).toEqual([DeliveryMode.Competing, DeliveryMode.Broadcast]);
	});

	it("reports an ended subscription's cause", () => {
		probe.subscriptionEnded(sub, {
			status: "terminal",
			reason: "failed",
			cause: new Error("reset"),
		});

		expect(delegate.subscriptionEndedCalls[0].cause).toEqual(
			observedFailure({ name: "Error", message: "reset" }),
		);
	});

	it("reports no cause for a subscription that ended without one", () => {
		probe.subscriptionEnded(sub, { status: "terminal", reason: "retired" });

		expect(delegate.subscriptionEndedCalls[0]).not.toHaveProperty("cause");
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

		expect(delegate.handledCalls).toStrictEqual([
			{
				sub: source,
				msg: {
					...observedDelivery,
					eventId: undefined,
					producer: undefined,
					instanceId: undefined,
					stage: "ack",
				},
				timing,
			},
		]);
	});

	it("reports immutable metadata", async () => {
		const delivered = await deliveredTo(sub);

		probe.delivery(delivered).handled(timing);

		const [{ msg, sub: subscription, timing: reported }] =
			delegate.handledCalls;

		expect({
			msg: Object.isFrozen(msg),
			sub: Object.isFrozen(subscription),
			timing: Object.isFrozen(reported),
		}).toEqual({ msg: true, sub: true, timing: true });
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

	it("keeps a thrown delivery outside the failure observation", async () => {
		const delivered = await deliveredTo(sub);

		probe
			.delivery(delivered)
			.failed({ stage: "handler", cause: delivered.msg });

		expect(delegate.failedCalls[0].error).toEqual({
			name: "ThrownValue",
			message: expect.any(String),
		});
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
			message: expect.stringMatching(
				/trim orders, trim parking.*NOPERM 1, NOPERM 2/,
			),
			stack: expect.any(String),
			cause: observedFailure({
				name: "AggregateError",
				message: "NOPERM 1, NOPERM 2",
			}),
			reason: "permission",
		});
	});

	it.each([
		new SweepRefusedError({ reason: "unavailable" }),
		new TopologyReadRefusedError("disconnected"),
		new TopologyWriteRefusedError("permission"),
	])("observes the reason of a sweep that $name ended", (refusal) => {
		probe.sweepFailed(topic, refusal);

		expect(delegate.sweepFailedCalls[0].error.reason).toBe(refusal.reason);
	});

	it("observes any other failed sweep step with no reason", () => {
		probe.sweepFailed(topic, new Error("connection lost"));

		expect(delegate.sweepFailedCalls[0].error).toEqual(
			observedFailure({ name: "Error", message: "connection lost" }),
		);
	});

	it("observes a publish failure as its class, reason, message and event", () => {
		const refusal = new PublishRefusedError("disconnected", { topic, eventId });

		probe.publishFailed(topic, refusal);

		expect(delegate.publishFailedCalls[0].failure).toEqual({
			name: "PublishRefusedError",
			reason: "disconnected",
			message: refusal.message,
			eventId: eventId.value,
		});
	});

	it.each(topicReaders)(
		"gives %s observers detached topic metadata",
		(_, observe) => {
			const value = observe();

			expect(value).toEqual({ name: topic.name });
			expect(value).not.toBe(topic);
		},
	);

	it.each(topicReaders)(
		"gives %s observers frozen topic metadata",
		(_, observe) => {
			expect(Object.isFrozen(observe())).toBe(true);
		},
	);
});
