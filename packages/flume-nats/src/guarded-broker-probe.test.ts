import { beforeEach, describe, expect, it } from "bun:test";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { LoggingBrokerProbe } from "./logging-broker-probe";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { RejectingProbeLogger } from "./test-support/rejecting-probe-logger";
import { ThrowingBrokerProbe } from "./test-support/throwing-broker-probe";

interface ProbeCall {
	readonly call: string;
	readonly invoke: (probe: GuardedBrokerProbe) => void;
	readonly recorded: Partial<RecordingBrokerProbe>;
}

const calls: readonly ProbeCall[] = [
	{
		call: "connected",
		invoke: (probe) => probe.connected(),
		recorded: { connectionEvents: ["connected"] },
	},
	{
		call: "disconnected",
		invoke: (probe) => probe.disconnected(),
		recorded: { connectionEvents: ["disconnected"] },
	},
	{
		call: "reconnected",
		invoke: (probe) => probe.reconnected(),
		recorded: { connectionEvents: ["reconnected"] },
	},
	{
		call: "dialFailed",
		invoke: (probe) => probe.dialFailed(new Error("connection refused")),
		recorded: {
			dialFailures: [
				{
					name: "Error",
					message: "connection refused",
					stack: expect.any(String),
				},
			],
		},
	},
	{
		call: "statusWatchFailed",
		invoke: (probe) =>
			probe.statusWatchFailed(new TypeError("status stream failed")),
		recorded: {
			statusWatchFailures: [
				{
					name: "TypeError",
					message: "status stream failed",
					stack: expect.any(String),
				},
			],
		},
	},
	{
		call: "abandonedConnectionFailed",
		invoke: (probe) =>
			probe.abandonedConnectionFailed(new RangeError("dial refused")),
		recorded: {
			abandonedConnectionFailures: [
				{
					name: "RangeError",
					message: "dial refused",
					stack: expect.any(String),
				},
			],
		},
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
		"forwards $call to the delegate and nothing else",
		({ invoke, recorded }) => {
			invoke(probe);

			expect({ ...delegate }).toEqual({
				...new RecordingBrokerProbe(),
				...recorded,
			});
		},
	);

	it.each(calls)("swallows what the delegate throws on $call", ({ invoke }) => {
		const throwing = new GuardedBrokerProbe(new ThrowingBrokerProbe());

		expect(() => invoke(throwing)).not.toThrow();
	});

	it.each(calls)(
		"contains the rejection of the delegate's logger on $call",
		({ invoke }) => {
			const rejecting = new GuardedBrokerProbe(
				new LoggingBrokerProbe(new RejectingProbeLogger()),
			);

			expect(invoke(rejecting)).toBeUndefined();
		},
	);
});
