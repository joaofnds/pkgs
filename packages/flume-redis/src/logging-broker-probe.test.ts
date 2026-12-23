import { beforeEach, describe, expect, it } from "bun:test";
import { RecordingProbeLogger } from "@joaofnds/flume-test-support";
import { LoggingBrokerProbe } from "./logging-broker-probe";

describe(LoggingBrokerProbe, () => {
	let logger: RecordingProbeLogger;
	let probe: LoggingBrokerProbe;

	beforeEach(() => {
		logger = new RecordingProbeLogger();
		probe = new LoggingBrokerProbe(logger);
	});

	it("logs a connection at info", () => {
		probe.connected();

		expect(logger.lines).toEqual([
			{ level: "info", event: "flume.broker.connected", fields: {} },
		]);
	});

	it("logs a disconnection at error with its cause, without the driver's stack", () => {
		probe.disconnected({
			name: "Error",
			message: "read ECONNRESET",
			stack: "Error: read ECONNRESET\n    at TCP.onStreamRead",
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.broker.disconnected",
				fields: { failure: { name: "Error", message: "read ECONNRESET" } },
			},
		]);
	});

	it("logs a failed dial at warn with its cause, without the driver's stack", () => {
		probe.dialFailed({
			name: "Error",
			message: "connect ECONNREFUSED",
			stack: "Error: connect ECONNREFUSED\n    at TCPConnectWrap",
		});

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.broker.dial_failed",
				fields: { failure: { name: "Error", message: "connect ECONNREFUSED" } },
			},
		]);
	});

	it("logs a reconnection at info", () => {
		probe.reconnected();

		expect(logger.lines).toEqual([
			{ level: "info", event: "flume.broker.reconnected", fields: {} },
		]);
	});

	it("logs an unknown stream node size at warn with the reason, without the driver's stack", () => {
		probe.nodeSizeUnknown({
			name: "Error",
			message: "NOPERM config",
			stack: "Error: NOPERM config\n    at Decoder.write",
		});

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

	it("logs an unknown memory at warn with the reason, without the driver's stack", () => {
		probe.memoryUnknown({
			name: "Error",
			message: "NOPERM info",
			stack: "Error: NOPERM info\n    at Decoder.write",
		});

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.broker.memory_unknown",
				fields: { failure: { name: "Error", message: "NOPERM info" } },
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
