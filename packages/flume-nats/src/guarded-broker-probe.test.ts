import { beforeEach, describe, expect, it } from "bun:test";
import { deliveryFailurePoint } from "./consumer-drain";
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

	it("reports a delivery with an unreadable native sequence without exposing its getter error", () => {
		const point = deliveryFailurePoint(
			{
				get seq(): number {
					throw new Error("private native reply");
				},
			},
			false,
		);
		probe.deliveryFailed({
			name: "Error",
			message: "lease",
			subject: "orders",
			durable: "workers",
			...point,
		});
		expect(delegate.deliveryFailures).toEqual([
			{
				name: "Error",
				message: "lease",
				subject: "orders",
				durable: "workers",
				stage: "delivery",
				dispatchEntered: false,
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
