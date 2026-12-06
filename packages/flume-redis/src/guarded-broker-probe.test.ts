import { beforeEach, describe, expect, it } from "bun:test";
import {
	RedisDeliveryGap,
	RedisDeliveryIssue,
	RedisParkingIncident,
} from "./broker-probe";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { LoggingBrokerProbe } from "./logging-broker-probe";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { ThrowingBrokerProbe } from "./test-support/throwing-broker-probe";

const parkingIncident: RedisParkingIncident = {
	id: "incident-1",
	level: "error",
	sink: "orders.parking",
	status: "open",
	openedAt: 1,
	operation: "park",
	issue: "refused",
};

const deliveryIssue: RedisDeliveryIssue = {
	stream: "orders",
	group: "billing",
	id: "4-0",
	reason: "trimmed-pending",
};

const deliveryGap: RedisDeliveryGap = {
	stream: "orders",
	group: "flume:audit:host-a",
	after: "4-0",
	through: "6-0",
	missed: "unknown",
};

const calls: {
	call: string;
	invoke: (probe: GuardedBrokerProbe) => void;
	recorded: (delegate: RecordingBrokerProbe) => unknown;
	expected: unknown;
}[] = [
	{
		call: "connected",
		invoke: (probe) => probe.connected(),
		recorded: (delegate) => delegate.connectionEvents,
		expected: ["connected"],
	},
	{
		call: "disconnected",
		invoke: (probe) => probe.disconnected(),
		recorded: (delegate) => delegate.connectionEvents,
		expected: ["disconnected"],
	},
	{
		call: "reconnected",
		invoke: (probe) => probe.reconnected(),
		recorded: (delegate) => delegate.connectionEvents,
		expected: ["reconnected"],
	},
	{
		call: "connectionAbandoned",
		invoke: (probe) => probe.connectionAbandoned(new Error("gave up")),
		recorded: (delegate) => delegate.connectionAbandonedCalls,
		expected: [{ name: "Error", message: "gave up" }],
	},
	{
		call: "reclaimed",
		invoke: (probe) => probe.reclaimed(3),
		recorded: (delegate) => delegate.reclaimedCounts,
		expected: [3],
	},
	{
		call: "reclaimFailed",
		invoke: (probe) => probe.reclaimFailed(new Error("reclaim failed")),
		recorded: (delegate) => delegate.reclaimFailures,
		expected: [{ name: "Error", message: "reclaim failed" }],
	},
	{
		call: "healthCheckFailed",
		invoke: (probe) => probe.healthCheckFailed(new Error("ping failed")),
		recorded: (delegate) => delegate.healthCheckFailures,
		expected: [{ name: "Error", message: "ping failed" }],
	},
	{
		call: "consumerStalled",
		invoke: (probe) =>
			probe.consumerStalled({
				stream: "stream",
				group: "group",
				consecutive: 2,
				error: new Error("stall"),
			}),
		recorded: (delegate) => delegate.consumerStalledCalls,
		expected: [
			{
				stream: "stream",
				group: "group",
				consecutive: 2,
				error: { name: "Error", message: "stall" },
			},
		],
	},
	{
		call: "consumerStopped",
		invoke: (probe) =>
			probe.consumerStopped({
				stream: "stream",
				group: "group",
				error: new Error("nogroup"),
			}),
		recorded: (delegate) => delegate.consumerStoppedCalls,
		expected: [
			{
				stream: "stream",
				group: "group",
				error: { name: "Error", message: "nogroup" },
			},
		],
	},
	{
		call: "parkingIncident",
		invoke: (probe) => probe.parkingIncident(parkingIncident),
		recorded: (delegate) => delegate.parkingIncidents,
		expected: [parkingIncident],
	},
	{
		call: "policyFailed",
		invoke: (probe) => probe.policyFailed(new Error("policy")),
		recorded: (delegate) => delegate.policyFailures,
		expected: [{ name: "Error", message: "policy" }],
	},
	{
		call: "deliveryIssue",
		invoke: (probe) => probe.deliveryIssue(deliveryIssue),
		recorded: (delegate) => delegate.deliveryIssues,
		expected: [deliveryIssue],
	},
	{
		call: "nodeSizeUnknown",
		invoke: (probe) => probe.nodeSizeUnknown(new Error("NOPERM")),
		recorded: (delegate) => delegate.nodeSizeUnknownCauses,
		expected: [{ name: "Error", message: "NOPERM" }],
	},
	{
		call: "confirmUnreachable",
		invoke: (probe) => probe.confirmUnreachable({ replicas: 2, connected: 1 }),
		recorded: (delegate) => delegate.confirmUnreachableCalls,
		expected: [{ replicas: 2, connected: 1 }],
	},
	{
		call: "memoryUnbounded",
		invoke: (probe) => probe.memoryUnbounded(),
		recorded: (delegate) => delegate.memoryUnboundedCalls,
		expected: 1,
	},
	{
		call: "deliveryGap",
		invoke: (probe) => probe.deliveryGap(deliveryGap),
		recorded: (delegate) => delegate.deliveryGaps,
		expected: [deliveryGap],
	},
];

describe(GuardedBrokerProbe, () => {
	let delegate: RecordingBrokerProbe;
	let probe: GuardedBrokerProbe;

	beforeEach(() => {
		delegate = new RecordingBrokerProbe();
		probe = new GuardedBrokerProbe(delegate);
	});

	it.each(calls)(
		"forwards $call to the delegate",
		({ invoke, recorded, expected }) => {
			invoke(probe);

			expect(recorded(delegate)).toEqual(expected);
		},
	);

	it("strips capabilities from observed failures", () => {
		const fault = Object.assign(new Error("lost"), {
			body: Uint8Array.of(1),
			ack() {},
		});

		probe.consumerStopped({ stream: "orders", group: "billing", error: fault });

		expect(delegate.consumerStoppedCalls[0].error).toEqual({
			name: "Error",
			message: "lost",
		});
		expect(Object.isFrozen(delegate.consumerStoppedCalls[0].error)).toBe(true);
	});

	it("forwards a frozen copy of a delivery gap", () => {
		probe.deliveryGap(deliveryGap);

		expect(delegate.deliveryGaps[0]).not.toBe(deliveryGap);
		expect(Object.isFrozen(delegate.deliveryGaps[0])).toBe(true);
	});

	it("returns to the broker while containing a logger rejection", () => {
		const logging = new LoggingBrokerProbe({
			async info() {
				throw new Error("logger unavailable");
			},
			warn() {},
			error() {},
		});

		const returned = new GuardedBrokerProbe(logging).connected();

		expect(returned).toBeUndefined();
	});

	describe("when the delegate throws", () => {
		const throwing = new GuardedBrokerProbe(new ThrowingBrokerProbe());

		it.each(calls)("contains the failure of $call", ({ invoke }) => {
			const call = () => invoke(throwing);

			expect(call).not.toThrow();
		});
	});
});
