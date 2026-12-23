import { beforeEach, describe, expect, it } from "bun:test";
import { RejectingProbeLogger } from "@joaofnds/flume-test-support";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { LoggingBrokerProbe } from "./logging-broker-probe";
import { CapableError } from "./test-support/capable-error";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { ThrowingBrokerProbe } from "./test-support/throwing-broker-probe";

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
		invoke: (probe) => probe.disconnected(new Error("read ECONNRESET")),
		recorded: (delegate) => delegate.disconnectedCauses,
		expected: [
			{
				name: "Error",
				message: "read ECONNRESET",
				stack: expect.any(String),
			},
		],
	},
	{
		call: "reconnected",
		invoke: (probe) => probe.reconnected(),
		recorded: (delegate) => delegate.connectionEvents,
		expected: ["reconnected"],
	},
	{
		call: "dialFailed",
		invoke: (probe) => probe.dialFailed(new Error("connect ECONNREFUSED")),
		recorded: (delegate) => delegate.dialFailedCauses,
		expected: [
			{
				name: "Error",
				message: "connect ECONNREFUSED",
				stack: expect.any(String),
			},
		],
	},
	{
		call: "nodeSizeUnknown",
		invoke: (probe) => probe.nodeSizeUnknown(new Error("NOPERM")),
		recorded: (delegate) => delegate.nodeSizeUnknownCauses,
		expected: [{ name: "Error", message: "NOPERM", stack: expect.any(String) }],
	},
	{
		call: "confirmUnreachable",
		invoke: (probe) => probe.confirmUnreachable({ replicas: 2, connected: 1 }),
		recorded: (delegate) => delegate.confirmUnreachableCalls,
		expected: [{ replicas: 2, connected: 1 }],
	},
	{
		call: "memoryUnknown",
		invoke: (probe) => probe.memoryUnknown(new Error("NOPERM info")),
		recorded: (delegate) => delegate.memoryUnknownCauses,
		expected: [
			{ name: "Error", message: "NOPERM info", stack: expect.any(String) },
		],
	},
	{
		call: "memoryUnbounded",
		invoke: (probe) => probe.memoryUnbounded(),
		recorded: (delegate) => delegate.memoryUnboundedCalls,
		expected: 1,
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
		probe.nodeSizeUnknown(new CapableError("NOPERM"));

		expect(delegate.nodeSizeUnknownCauses).toEqual([
			{ name: "Error", message: "NOPERM", stack: expect.any(String) },
		]);
		expect(Object.isFrozen(delegate.nodeSizeUnknownCauses[0])).toBe(true);
	});

	it("forwards a frozen copy of an unreachable confirmation", () => {
		const unreachable = { replicas: 2, connected: 1 };

		probe.confirmUnreachable(unreachable);

		expect(delegate.confirmUnreachableCalls[0]).not.toBe(unreachable);
		expect(Object.isFrozen(delegate.confirmUnreachableCalls[0])).toBe(true);
	});

	describe("when the delegate's logger rejects", () => {
		const rejecting = new GuardedBrokerProbe(
			new LoggingBrokerProbe(new RejectingProbeLogger()),
		);

		it.each(calls)("contains the rejection of $call", ({ invoke }) => {
			const returned = invoke(rejecting);

			expect(returned).toBeUndefined();
		});
	});

	describe("when the delegate throws", () => {
		const throwing = new GuardedBrokerProbe(new ThrowingBrokerProbe());

		it.each(calls)("contains the failure of $call", ({ invoke }) => {
			expect(() => invoke(throwing)).not.toThrow();
		});
	});
});
