import { beforeEach, describe, expect, it } from "bun:test";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { ThrowingBrokerProbe } from "./test-support/throwing-broker-probe";

describe(GuardedBrokerProbe, () => {
	let delegate: RecordingBrokerProbe;
	let probe: GuardedBrokerProbe;

	beforeEach(() => {
		delegate = new RecordingBrokerProbe();
		probe = new GuardedBrokerProbe(delegate);
	}, 30_000);

	it("forwards every call to the delegate", () => {
		probe.connected();
		probe.disconnected();
		probe.reconnected();
		probe.statusWatchFailed(new TypeError("status stream failed"));
		probe.abandonedConnectionFailed(new RangeError("dial refused"));

		expect(delegate.connectionEvents).toEqual([
			"connected",
			"disconnected",
			"reconnected",
		]);
		expect(delegate.statusWatchFailures).toEqual([
			{ name: "TypeError", message: "status stream failed" },
		]);
		expect(delegate.abandonedConnectionFailures).toEqual([
			{ name: "RangeError", message: "dial refused" },
		]);
	});

	it("swallows errors thrown by the delegate", () => {
		const throwing = new GuardedBrokerProbe(new ThrowingBrokerProbe());

		expect(() => throwing.connected()).not.toThrow();
		expect(() => throwing.disconnected()).not.toThrow();
		expect(() => throwing.reconnected()).not.toThrow();
		expect(() => throwing.statusWatchFailed(new Error("x"))).not.toThrow();
		expect(() =>
			throwing.abandonedConnectionFailed(new Error("x")),
		).not.toThrow();
	});
});
