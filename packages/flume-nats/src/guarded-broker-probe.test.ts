import { beforeEach, describe, expect, it } from "bun:test";

import {
	observedFailure,
	RejectingProbeLogger,
} from "@joaofnds/flume-test-support";

import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { LoggingBrokerProbe } from "./logging-broker-probe";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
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
		invoke: (probe) => probe.disconnected(new Error("connection lost")),
		recorded: {
			connectionEvents: ["disconnected"],
			disconnections: [
				observedFailure({ name: "Error", message: "connection lost" }),
			],
		},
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
				observedFailure({ name: "Error", message: "connection refused" }),
			],
		},
	},
	{
		call: "statusWatchFailed",
		invoke: (probe) =>
			probe.statusWatchFailed(new TypeError("status stream failed")),
		recorded: {
			statusWatchFailures: [
				observedFailure({ name: "TypeError", message: "status stream failed" }),
			],
		},
	},
	{
		call: "authenticatorFailed",
		invoke: (probe) =>
			probe.authenticatorFailed(new SyntaxError("secret unreadable")),
		recorded: {
			authenticatorFailures: [
				observedFailure({ name: "SyntaxError", message: "secret unreadable" }),
			],
		},
	},
	{
		call: "abandonedConnectionFailed",
		invoke: (probe) =>
			probe.abandonedConnectionFailed(new RangeError("dial refused")),
		recorded: {
			abandonedConnectionFailures: [
				observedFailure({ name: "RangeError", message: "dial refused" }),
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
