import { beforeEach, describe, expect, it } from "bun:test";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { ThrowingBrokerProbe } from "./test-support/throwing-broker-probe";

const pullFailure = {
	name: "Error",
	message: "deliver boom",
	subject: "flume.orders",
	durable: "orders__workers",
	stage: "pull",
	dispatchEntered: false,
} as const;

describe(GuardedBrokerProbe, () => {
	let delegate: RecordingBrokerProbe;
	let probe: GuardedBrokerProbe;

	beforeEach(() => {
		delegate = new RecordingBrokerProbe();
		probe = new GuardedBrokerProbe(delegate);
	}, 30_000);

	it("forwards every call to the delegate", () => {
		const stopped = new Error("stopped");

		probe.connected();
		probe.disconnected();
		probe.reconnected();
		probe.statusWatchFailed(new TypeError("status stream failed"));
		probe.abandonedConnectionFailed(new RangeError("dial refused"));
		const internal = { ...pullFailure, privateField: "not for probes" };
		probe.deliveryFailed(internal);
		probe.consumerStopped({
			subject: "flume.orders",
			durable: "orders__workers",
			error: stopped,
		});
		probe.consumerStalled({
			subject: "flume.orders",
			durable: "orders__workers",
			reason: "heartbeats_missed",
			occurrences: 1,
		});
		probe.consumerDegraded({
			subject: "flume.orders",
			durable: "orders__workers",
			reason: "no_responders",
			occurrences: 1,
		});

		expect(delegate.connectedCount).toBe(1);
		expect(delegate.disconnectedCount).toBe(1);
		expect(delegate.reconnectedCount).toBe(1);
		expect(delegate.statusWatchFailures).toEqual([
			{ name: "TypeError", message: "status stream failed" },
		]);
		expect(delegate.abandonedConnectionFailures).toEqual([
			{ name: "RangeError", message: "dial refused" },
		]);
		expect(delegate.deliveryFailures).toEqual([pullFailure]);
		expect(Object.isFrozen(delegate.deliveryFailures[0])).toBe(true);
		expect(delegate.consumerStoppedCalls).toEqual([
			{
				subject: "flume.orders",
				durable: "orders__workers",
				error: { name: "Error", message: "stopped" },
			},
		]);
		expect(delegate.consumerStalledCalls).toEqual([
			{
				subject: "flume.orders",
				durable: "orders__workers",
				reason: "heartbeats_missed",
				occurrences: 1,
				consecutive: undefined,
			},
		]);
		expect(delegate.consumerDegradedCalls).toEqual([
			{
				subject: "flume.orders",
				durable: "orders__workers",
				reason: "no_responders",
				occurrences: 1,
			},
		]);
	});

	it("forwards a frozen copy of a delivery gap", () => {
		const gap = {
			stream: "flume-orders",
			durable: "orders__audit__host-a",
			after: 4,
			through: 8,
			missed: "unknown" as const,
		};

		probe.deliveryGap(gap);

		expect(delegate.deliveryGaps).toEqual([gap]);
		expect(delegate.deliveryGaps[0]).not.toBe(gap);
		expect(Object.isFrozen(delegate.deliveryGaps[0])).toBe(true);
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
		expect(() => throwing.deliveryFailed(pullFailure)).not.toThrow();
		expect(() =>
			throwing.consumerStopped({
				subject: "flume.orders",
				durable: "orders__workers",
				error: new Error("x"),
			}),
		).not.toThrow();
		expect(() =>
			throwing.consumerStalled({
				subject: "flume.orders",
				durable: "orders__workers",
				reason: "heartbeats_missed",
				occurrences: 1,
			}),
		).not.toThrow();
		expect(() =>
			throwing.consumerDegraded({
				subject: "flume.orders",
				durable: "orders__workers",
				reason: "no_responders",
				occurrences: 1,
			}),
		).not.toThrow();
	});
});
