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
});
