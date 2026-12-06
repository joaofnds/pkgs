import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	type DeliveryObservation,
	type FailureObservation,
	type GapObservation,
	type ParkedExpiryObservation,
	type Probe,
	type SubscriptionObservation,
} from "../index";
import { FakeProbe } from "./fake-probe";

const sub: SubscriptionObservation = {
	topic: "orders",
	namespace: "billing",
	name: "charge",
	delivery: DeliveryMode.Competing,
};
const msg: DeliveryObservation = { topic: "orders", id: "1", deliveryCount: 1 };
const error: FailureObservation = { name: "Error", message: "unavailable" };

interface Recording {
	readonly recorded: readonly unknown[];
	readonly expected: readonly unknown[];
}

const records: Record<keyof Probe, (probe: FakeProbe) => Recording> = {
	handlerInvoked(probe) {
		probe.handlerInvoked(sub, msg);
		return { recorded: probe.handlerInvocations, expected: [msg] };
	},
	settlementFailed(probe) {
		probe.settlementFailed(sub, msg, error);
		return {
			recorded: probe.settlementFailedCalls,
			expected: [{ sub, msg, error }],
		};
	},
	consumerEnded(probe) {
		probe.consumerEnded({
			reason: "failed",
			cause: error,
		});
		return {
			recorded: probe.consumerEndings,
			expected: [{ reason: "failed", cause: error }],
		};
	},
	policyFailed(probe) {
		probe.policyFailed(error);
		return { recorded: probe.policyFailures, expected: [error] };
	},
	topologyDrift(probe) {
		const drift = {
			topic: "orders",
			field: "max_msgs",
			declared: -1,
			actual: 1_000,
		};
		probe.topologyDrift(drift);
		return { recorded: probe.topologyDrifts, expected: [drift] };
	},
	topologyRereadFailed(probe) {
		const failure = { topic: "orders", cause: error };
		probe.topologyRereadFailed(failure);
		return { recorded: probe.topologyRereadFailures, expected: [failure] };
	},
	readFailed(probe) {
		probe.readFailed(sub, error);
		return { recorded: probe.readFailedCalls, expected: [{ sub, error }] };
	},
	sweepFailed(probe) {
		probe.sweepFailed({ name: "orders" }, error);
		return {
			recorded: probe.sweepFailedCalls,
			expected: [{ topic: { name: "orders" }, error }],
		};
	},
	gap(probe) {
		const gap: GapObservation = {
			topic: "orders",
			namespace: "billing",
			subscription: "charge",
			cause: "never-delivered",
			count: 2,
			bound: "exact",
		};
		probe.gap(gap);
		return { recorded: probe.gapCalls, expected: [gap] };
	},
	parkedExpired(probe) {
		const expiry: ParkedExpiryObservation = {
			topic: "orders",
			namespace: "billing",
			subscription: "charge",
			count: 2,
			bound: "exact",
		};
		probe.parkedExpired(expiry);
		return { recorded: probe.parkedExpiredCalls, expected: [expiry] };
	},
	published(probe) {
		probe.published({ name: "orders" });
		return { recorded: probe.publishedTopics, expected: [{ name: "orders" }] };
	},
	publishFailed(probe) {
		probe.publishFailed({ name: "orders" }, { ...error, reason: "deadline" });
		return {
			recorded: probe.publishFailedCalls,
			expected: [
				{
					topic: { name: "orders" },
					failure: { ...error, reason: "deadline" },
				},
			],
		};
	},
	processed(probe) {
		probe.processed(sub, msg, { handlerDurationMs: 1, endToEndLatencyMs: 2 });
		return {
			recorded: probe.processedCalls,
			expected: [
				{ sub, msg, timing: { handlerDurationMs: 1, endToEndLatencyMs: 2 } },
			],
		};
	},
	failed(probe) {
		probe.failed(sub, msg, error);
		return { recorded: probe.failedCalls, expected: [{ sub, msg, error }] };
	},
	ackFailed(probe) {
		probe.ackFailed(sub, msg, error);
		return { recorded: probe.ackFailedCalls, expected: [{ sub, msg, error }] };
	},
	parked(probe) {
		probe.parked(sub, msg, "exhausted");
		return {
			recorded: probe.parkedCalls,
			expected: [{ sub, msg, cause: "exhausted" }],
		};
	},
	dropped(probe) {
		probe.dropped(sub, msg, "exhausted");
		return {
			recorded: probe.droppedCalls,
			expected: [{ sub, msg, cause: "exhausted" }],
		};
	},
	parkFailed(probe) {
		probe.parkFailed(sub, msg, error);
		return { recorded: probe.parkFailedCalls, expected: [{ sub, msg, error }] };
	},
};

describe(FakeProbe, () => {
	it.each(Object.entries(records))("records every %s call", (_, call) => {
		const { recorded, expected } = call(new FakeProbe());

		expect(recorded).toEqual(expected);
	});
});
