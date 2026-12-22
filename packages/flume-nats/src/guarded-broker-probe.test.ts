import { beforeEach, describe, expect, it } from "bun:test";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { LoggingBrokerProbe } from "./logging-broker-probe";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { ThrowingBrokerProbe } from "./test-support/throwing-broker-probe";

describe(GuardedBrokerProbe, () => {
	let delegate: RecordingBrokerProbe;
	let probe: GuardedBrokerProbe;

	beforeEach(() => {
		delegate = new RecordingBrokerProbe();
		probe = new GuardedBrokerProbe(delegate);
	});

	it("forwards every call to the delegate", () => {
		probe.connected();
		probe.disconnected();
		probe.reconnected();
		probe.dialFailed(new Error("connection refused"));
		probe.statusWatchFailed(new TypeError("status stream failed"));
		probe.abandonedConnectionFailed(new RangeError("dial refused"));

		expect(delegate.connectionEvents).toEqual([
			"connected",
			"disconnected",
			"reconnected",
		]);
		expect(delegate.dialFailures).toEqual([
			{
				name: "Error",
				message: "connection refused",
				stack: expect.any(String),
			},
		]);
		expect(delegate.statusWatchFailures).toEqual([
			{
				name: "TypeError",
				message: "status stream failed",
				stack: expect.any(String),
			},
		]);
		expect(delegate.abandonedConnectionFailures).toEqual([
			{
				name: "RangeError",
				message: "dial refused",
				stack: expect.any(String),
			},
		]);
	});

	it("swallows errors thrown by the delegate", () => {
		const throwing = new GuardedBrokerProbe(new ThrowingBrokerProbe());

		expect(() => throwing.connected()).not.toThrow();
		expect(() => throwing.disconnected()).not.toThrow();
		expect(() => throwing.reconnected()).not.toThrow();
		expect(() => throwing.dialFailed(new Error("x"))).not.toThrow();
		expect(() => throwing.statusWatchFailed(new Error("x"))).not.toThrow();
		expect(() =>
			throwing.abandonedConnectionFailed(new Error("x")),
		).not.toThrow();
	});

	describe("when the delegate's logger rejects", () => {
		const rejecting = new GuardedBrokerProbe(
			new LoggingBrokerProbe({
				async info() {
					throw new Error("logger unavailable");
				},
				async warn() {
					throw new Error("logger unavailable");
				},
				async error() {
					throw new Error("logger unavailable");
				},
			}),
		);

		it.each([
			{ call: "connected", invoke: () => rejecting.connected() },
			{ call: "disconnected", invoke: () => rejecting.disconnected() },
			{ call: "reconnected", invoke: () => rejecting.reconnected() },
			{
				call: "dialFailed",
				invoke: () => rejecting.dialFailed(new Error("x")),
			},
			{
				call: "statusWatchFailed",
				invoke: () => rejecting.statusWatchFailed(new Error("x")),
			},
			{
				call: "abandonedConnectionFailed",
				invoke: () => rejecting.abandonedConnectionFailed(new Error("x")),
			},
		])("contains the rejection of $call", ({ invoke }) => {
			const returned = invoke();

			expect(returned).toBeUndefined();
		});
	});
});
