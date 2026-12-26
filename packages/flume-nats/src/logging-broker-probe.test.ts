import { beforeEach, describe, expect, it } from "bun:test";

import { RecordingProbeLogger } from "@joaofnds/flume-test-support";

import { LoggingBrokerProbe } from "./logging-broker-probe";

describe(LoggingBrokerProbe, () => {
	const logger = new RecordingProbeLogger();
	let probe: LoggingBrokerProbe;

	beforeEach(() => {
		logger.reset();
		probe = new LoggingBrokerProbe(logger);
	});

	it("logs a connection at info", () => {
		probe.connected();

		expect(logger.lines).toEqual([
			{ level: "info", event: "flume.broker.connected", fields: {} },
		]);
	});

	it("logs a disconnection at error with the failure", () => {
		probe.disconnected({
			name: "ConnectionError",
			message: "connection lost",
			stack: "ConnectionError: connection lost\n    at close (driver.js:1:1)",
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.broker.disconnected",
				fields: { error: "connection lost" },
			},
		]);
	});

	it("logs a reconnection at info", () => {
		probe.reconnected();

		expect(logger.lines).toEqual([
			{ level: "info", event: "flume.broker.reconnected", fields: {} },
		]);
	});

	it("logs a failed dial at warn with the failure", () => {
		probe.dialFailed({
			name: "Error",
			message: "connection refused",
			stack: "Error: connection refused\n    at dial (driver.js:1:1)",
		});

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.broker.dial_failed",
				fields: {
					error: "connection refused",
				},
			},
		]);
	});

	it("logs a failure of the authenticator at warn", () => {
		probe.authenticatorFailed({
			name: "Error",
			message: "secret unreadable",
			stack: "Error: secret unreadable\n    at read (secrets.js:1:1)",
		});

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.broker.authenticator_failed",
				fields: {
					error: "secret unreadable",
				},
			},
		]);
	});

	it("logs a status watch failure at error with the failure", () => {
		probe.statusWatchFailed({
			name: "TypeError",
			message: "status stream failed",
			stack: "TypeError: status stream failed\n    at read (driver.js:1:1)",
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.broker.status_watch_failed",
				fields: {
					error: "status stream failed",
				},
			},
		]);
	});

	it("logs a failure of a connection its start abandoned at warn", () => {
		probe.abandonedConnectionFailed({
			name: "ConnectionError",
			message: "dial refused",
			stack: "ConnectionError: dial refused\n    at dial (driver.js:1:1)",
		});

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.broker.abandoned_connection_failed",
				fields: {
					error: "dial refused",
				},
			},
		]);
	});
});
