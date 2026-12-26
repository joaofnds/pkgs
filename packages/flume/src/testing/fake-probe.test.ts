import { describe, expect, it } from "bun:test";

import {
	DeliveryMode,
	type DeliveryObservation,
	type FailureObservation,
	type GapObservation,
	type ParkedExpiryObservation,
	type Probe,
	type SubscriptionEndObservation,
	type SubscriptionObservation,
	type SubscriptionWaitObservation,
	type TopologyDriftObservation,
} from "../index";
import { FakeProbe } from "./fake-probe";

const sub: SubscriptionObservation = {
	topic: "orders",
	namespace: "billing",
	subscription: "charge",
	delivery: DeliveryMode.Competing,
};
const msg: DeliveryObservation = {
	topic: "orders",
	messageId: "1",
	deliveryCount: 1,
	stage: "handler",
	handlerInvoked: true,
};
const error: FailureObservation = { name: "Error", message: "unavailable" };

interface Recording {
	readonly report: (probe: FakeProbe) => void;
	readonly recorded: (probe: FakeProbe) => readonly unknown[];
	readonly expected: unknown;
}

const drift: TopologyDriftObservation = {
	topic: "orders",
	field: "max_msgs",
	declared: -1,
	actual: 1_000,
};
const end: SubscriptionEndObservation = {
	reason: "failed",
	topic: "orders",
	namespace: "billing",
	subscription: "charge",
	delivery: DeliveryMode.Competing,
	cause: error,
};
const gap: GapObservation = {
	topic: "orders",
	namespace: "billing",
	subscription: "charge",
	cause: "never-delivered",
	count: 2,
	bound: "exact",
};
const expiry: ParkedExpiryObservation = {
	topic: "orders",
	namespace: "billing",
	subscription: "charge",
	count: 2,
	bound: "exact",
};
const wait: SubscriptionWaitObservation = {
	...sub,
	reason: "topic-not-declared",
};
const timing = { handlerDurationMs: 1, endToEndLatencyMs: 2 };

const records: Record<keyof Probe, Recording> = {
	subscriptionWaiting: {
		report: (probe) => probe.subscriptionWaiting(wait),
		recorded: (probe) => probe.subscriptionWaitingCalls,
		expected: wait,
	},
	subscriptionEnded: {
		report: (probe) => probe.subscriptionEnded(end),
		recorded: (probe) => probe.subscriptionEndedCalls,
		expected: end,
	},
	topologyDrift: {
		report: (probe) => probe.topologyDrift(drift),
		recorded: (probe) => probe.topologyDriftCalls,
		expected: drift,
	},
	topologyRereadFailed: {
		report: (probe) =>
			probe.topologyRereadFailed({ topic: "orders", cause: error }),
		recorded: (probe) => probe.topologyRereadFailedCalls,
		expected: { topic: "orders", cause: error },
	},
	readFailed: {
		report: (probe) => probe.readFailed(sub, error),
		recorded: (probe) => probe.readFailedCalls,
		expected: { sub, error },
	},
	sweepFailed: {
		report: (probe) => probe.sweepFailed({ name: "orders" }, error),
		recorded: (probe) => probe.sweepFailedCalls,
		expected: { topic: { name: "orders" }, error },
	},
	gap: {
		report: (probe) => probe.gap(gap),
		recorded: (probe) => probe.gapCalls,
		expected: gap,
	},
	parkedExpired: {
		report: (probe) => probe.parkedExpired(expiry),
		recorded: (probe) => probe.parkedExpiredCalls,
		expected: expiry,
	},
	published: {
		report: (probe) => probe.published({ name: "orders" }),
		recorded: (probe) => probe.publishedCalls,
		expected: { name: "orders" },
	},
	publishFailed: {
		report: (probe) =>
			probe.publishFailed(
				{ name: "orders" },
				{ ...error, reason: "deadline", eventId: "order-42" },
			),
		recorded: (probe) => probe.publishFailedCalls,
		expected: {
			topic: { name: "orders" },
			failure: { ...error, reason: "deadline", eventId: "order-42" },
		},
	},
	handled: {
		report: (probe) => probe.handled(sub, msg, timing),
		recorded: (probe) => probe.handledCalls,
		expected: { sub, msg, timing },
	},
	failed: {
		report: (probe) => probe.failed(sub, msg, error),
		recorded: (probe) => probe.failedCalls,
		expected: { sub, msg, error },
	},
	ackFailed: {
		report: (probe) => probe.ackFailed(sub, msg, error),
		recorded: (probe) => probe.ackFailedCalls,
		expected: { sub, msg, error },
	},
	handBackFailed: {
		report: (probe) => probe.handBackFailed(sub, msg, error),
		recorded: (probe) => probe.handBackFailedCalls,
		expected: { sub, msg, error },
	},
	leaseExtensionFailed: {
		report: (probe) => probe.leaseExtensionFailed(sub, msg, error),
		recorded: (probe) => probe.leaseExtensionFailedCalls,
		expected: { sub, msg, error },
	},
	parked: {
		report: (probe) => probe.parked(sub, msg, "exhausted"),
		recorded: (probe) => probe.parkedCalls,
		expected: { sub, msg, cause: "exhausted" },
	},
	dropped: {
		report: (probe) => probe.dropped(sub, msg, "exhausted"),
		recorded: (probe) => probe.droppedCalls,
		expected: { sub, msg, cause: "exhausted" },
	},
	parkFailed: {
		report: (probe) => probe.parkFailed(sub, msg, error),
		recorded: (probe) => probe.parkFailedCalls,
		expected: { sub, msg, error },
	},
};

describe(FakeProbe, () => {
	it.each(Object.entries(records))(
		"records every %s call",
		(_, { report, recorded, expected }) => {
			const probe = new FakeProbe();

			report(probe);

			expect(recorded(probe)).toEqual([expected]);
		},
	);

	it.each(Object.entries(records))(
		"forgets every %s call once reset",
		(_, { report, recorded }) => {
			const probe = new FakeProbe();
			report(probe);

			probe.reset();

			expect(recorded(probe)).toEqual([]);
		},
	);
});
