import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	type DeliveryObservation,
	type FailureObservation,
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

const records: Record<keyof Probe, (probe: FakeProbe) => readonly unknown[]> = {
	handlerInvoked(probe) {
		probe.handlerInvoked(sub, msg);
		return probe.handlerInvocations;
	},
	retryFallback(probe) {
		probe.retryFallback(sub, "hook-threw");
		return probe.retryFallbacks;
	},
	settlementFailed(probe) {
		probe.settlementFailed(sub, msg, error);
		return probe.settlementFailedCalls;
	},
	consumerEnded(probe) {
		probe.consumerEnded({
			scope: "subscription",
			reason: "failed",
			cause: error,
		});
		return probe.consumerEndings;
	},
	policyFailed(probe) {
		probe.policyFailed(error);
		return probe.policyFailures;
	},
	published(probe) {
		probe.published({ name: "orders" });
		return probe.publishedTopics;
	},
	publishFailed(probe) {
		probe.publishFailed({ name: "orders" }, { ...error, cause: "deadline" });
		return probe.publishFailedCalls;
	},
	processed(probe) {
		probe.processed(sub, msg, { handlerDurationMs: 1, endToEndLatencyMs: 2 });
		return probe.processedCalls;
	},
	failed(probe) {
		probe.failed(sub, msg, error);
		return probe.failedCalls;
	},
	ackFailed(probe) {
		probe.ackFailed(sub, msg, error);
		return probe.ackFailedCalls;
	},
	deadLettered(probe) {
		probe.deadLettered(sub, msg);
		return probe.deadLetteredCalls;
	},
};

describe(FakeProbe, () => {
	it.each(Object.entries(records))("records every %s call", (_, call) => {
		const probe = new FakeProbe();

		expect(call(probe)).toHaveLength(1);
	});
});
