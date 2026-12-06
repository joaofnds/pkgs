import { beforeEach, describe, expect, it } from "bun:test";
import { RecordingProbeLogger } from "@joaofnds/flume-test-support";
import { LoggingBrokerProbe } from "./logging-broker-probe";

describe(LoggingBrokerProbe, () => {
	let logger: RecordingProbeLogger;
	let probe: LoggingBrokerProbe;

	beforeEach(() => {
		logger = new RecordingProbeLogger();
		probe = new LoggingBrokerProbe(logger);
	}, 30_000);

	it("logs a connection at info", () => {
		probe.connected();

		expect(logger.lines).toEqual([
			{ level: "info", event: "flume.broker.connected", fields: {} },
		]);
	});

	it("logs a disconnection at error", () => {
		probe.disconnected();

		expect(logger.lines).toEqual([
			{ level: "error", event: "flume.broker.disconnected", fields: {} },
		]);
	});

	it("logs a reconnection at info", () => {
		probe.reconnected();

		expect(logger.lines).toEqual([
			{ level: "info", event: "flume.broker.reconnected", fields: {} },
		]);
	});

	it("logs a connection abandoned at error with the reason", () => {
		probe.connectionAbandoned(new Error("gave up reconnecting"));

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.broker.connection_abandoned",
				fields: { error: "gave up reconnecting" },
			},
		]);
	});

	it("logs reclaimed messages at info with the count", () => {
		probe.reclaimed(7);

		expect(logger.lines).toEqual([
			{ level: "info", event: "flume.broker.reclaimed", fields: { count: 7 } },
		]);
	});

	it("logs a reclaim failure at error with the reason", () => {
		probe.reclaimFailed(new Error("reclaim blew up"));

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.broker.reclaim_failed",
				fields: { error: "reclaim blew up" },
			},
		]);
	});

	it("logs an unknown stream node size at warn with the reason", () => {
		probe.nodeSizeUnknown({ name: "Error", message: "NOPERM config" });

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.broker.node_size_unknown",
				fields: { failure: { name: "Error", message: "NOPERM config" } },
			},
		]);
	});

	it("logs an unreachable confirmation at warn with the replicas asked for and connected", () => {
		probe.confirmUnreachable({ replicas: 2, connected: 1 });

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.broker.confirm_unreachable",
				fields: { replicas: 2, connected: 1 },
			},
		]);
	});

	it("logs an unbounded memory at warn", () => {
		probe.memoryUnbounded();

		expect(logger.lines).toEqual([
			{ level: "warn", event: "flume.broker.memory_unbounded", fields: {} },
		]);
	});

	it("logs a health check failure at warn with the reason", () => {
		probe.healthCheckFailed(new Error("hb blew up"));

		expect(logger.lines[0]).toEqual({
			level: "warn",
			event: "flume.broker.health_check_failed",
			fields: { error: "hb blew up" },
		});
	});

	it("logs a consumer stop at error with the stream, group and reason", () => {
		probe.consumerStopped({
			stream: "orders",
			group: "orders__workers",
			error: new Error("boom"),
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.broker.consumer_stopped",
				fields: {
					stream: "orders",
					group: "orders__workers",
					error: "boom",
				},
			},
		]);
	});

	it("logs a consumer stall at error with the stream, group, count and reason", () => {
		probe.consumerStalled({
			stream: "orders",
			group: "orders__workers",
			consecutive: 2,
			error: new Error("NOPERM"),
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.broker.consumer_stalled",
				fields: {
					stream: "orders",
					group: "orders__workers",
					consecutive: 2,
					error: "NOPERM",
				},
			},
		]);
	});

	it("logs a delivery gap at error with the stream, group, window and count", () => {
		probe.deliveryGap({
			stream: "orders",
			group: "flume:audit:host-a",
			after: "4-0",
			through: "6-0",
			missed: 1,
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.broker.delivery_gap",
				fields: {
					stream: "orders",
					group: "flume:audit:host-a",
					after: "4-0",
					through: "6-0",
					missed: 1,
				},
			},
		]);
	});

	it("stringifies a non-Error failure reason", () => {
		probe.reclaimFailed({
			name: "ThrownValue",
			message: "plain string reason",
		});

		expect(logger.lines[0].fields.error).toBe("plain string reason");
	});
});
