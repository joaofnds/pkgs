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
	}, 30_000);

	it("forwards every call to the delegate", () => {
		probe.connected();
		probe.disconnected();
		probe.reconnected();
		probe.connectionAbandoned(new Error("gave up"));
		probe.reclaimed(3);
		probe.reclaimFailed(new Error("reclaim boom"));
		probe.healthCheckFailed(new Error("hb boom"));
		probe.consumerStalled({
			stream: "stream",
			group: "group",
			consecutive: 2,
			error: new Error("stall"),
		});
		probe.consumerStopped({
			stream: "stream",
			group: "group",
			error: new Error("nogroup"),
		});

		expect(delegate.connectedCount).toBe(1);
		expect(delegate.disconnectedCount).toBe(1);
		expect(delegate.reconnectedCount).toBe(1);
		expect(delegate.connectionAbandonedCalls).toHaveLength(1);
		expect(delegate.reclaimedCounts).toEqual([3]);
		expect(delegate.reclaimFailures).toHaveLength(1);
		expect(delegate.healthCheckFailures).toHaveLength(1);
		expect(delegate.consumerStalledCalls).toEqual([
			{
				stream: "stream",
				group: "group",
				consecutive: 2,
				error: { name: "Error", message: "stall" },
			},
		]);
		expect(delegate.consumerStoppedCalls).toEqual([
			{
				stream: "stream",
				group: "group",
				error: { name: "Error", message: "nogroup" },
			},
		]);
	});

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
		const gap = {
			stream: "orders",
			group: "flume:audit:host-a",
			after: "4-0",
			through: "6-0",
			missed: "unknown" as const,
		};

		probe.deliveryGap(gap);

		expect(delegate.deliveryGaps).toEqual([gap]);
		expect(delegate.deliveryGaps[0]).not.toBe(gap);
		expect(Object.isFrozen(delegate.deliveryGaps[0])).toBe(true);
	});

	it("contains a rejection from the logger after returning to the broker", async () => {
		const called = Promise.withResolvers<void>();
		const logger = new LoggingBrokerProbe({
			async info() {
				called.resolve();
				throw new Error("logger unavailable");
			},
			warn() {},
			error() {},
		});
		new GuardedBrokerProbe(logger).connected();
		await called.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
	});

	it("swallows errors thrown by the delegate", () => {
		const throwing = new GuardedBrokerProbe(new ThrowingBrokerProbe());

		expect(() => throwing.connected()).not.toThrow();
		expect(() => throwing.disconnected()).not.toThrow();
		expect(() => throwing.reconnected()).not.toThrow();
		expect(() => throwing.connectionAbandoned(new Error("x"))).not.toThrow();
		expect(() => throwing.reclaimed(1)).not.toThrow();
		expect(() => throwing.reclaimFailed(new Error("x"))).not.toThrow();
		expect(() => throwing.healthCheckFailed(new Error("x"))).not.toThrow();
		expect(() =>
			throwing.consumerStalled({
				stream: "stream",
				group: "group",
				consecutive: 2,
				error: new Error("x"),
			}),
		).not.toThrow();
		expect(() =>
			throwing.consumerStopped({
				stream: "stream",
				group: "group",
				error: new Error("x"),
			}),
		).not.toThrow();
	});
});
