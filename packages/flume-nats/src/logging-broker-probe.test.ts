import { beforeEach, describe, expect, it } from "bun:test";
import { ProbeLogger } from "@joaofnds/flume";
import { LoggingBrokerProbe } from "./logging-broker-probe";

interface Line {
	level: "info" | "warn" | "error";
	event: string;
	fields: Record<string, unknown>;
}

class RecordingLogger implements ProbeLogger {
	readonly lines: Line[] = [];

	info(event: string, fields: Record<string, unknown>): void {
		this.lines.push({ level: "info", event, fields });
	}

	warn(event: string, fields: Record<string, unknown>): void {
		this.lines.push({ level: "warn", event, fields });
	}

	error(event: string, fields: Record<string, unknown>): void {
		this.lines.push({ level: "error", event, fields });
	}
}

describe(LoggingBrokerProbe, () => {
	let logger: RecordingLogger;
	let probe: LoggingBrokerProbe;

	beforeEach(() => {
		logger = new RecordingLogger();
		probe = new LoggingBrokerProbe(logger);
	}, 30_000);

	it("warns while parking protects the original and reports the exhausted sink incident as an error", () => {
		probe.deliveryFailed({
			stage: "delivery",
			dispatchEntered: true,
			position: "1",
			subject: "live",
			durable: "worker",
			name: "PublishOutcomeError",
			message: "publish outcome: refused",
			parkingRetained: true,
		});
		probe.parkingStalled({
			id: "incident",
			subject: "parking",
			route: "live",
			position: "1",
			attempts: 8,
			elapsedMs: 242000,
		});
		expect(logger.lines.map(({ level, event }) => [level, event])).toEqual([
			["warn", "flume.broker.delivery_failed"],
			["error", "flume.broker.parking_stalled"],
		]);
	});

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

	it("logs a delivery failure at error with the reason", () => {
		const context = {
			subject: "flume.orders",
			durable: "orders__workers",
			stage: "delivery",
			position: "17",
			dispatchEntered: false,
		} as const;
		probe.deliveryFailed({
			name: "Error",
			message: "deliver blew up",
			...context,
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.broker.delivery_failed",
				fields: { error: "deliver blew up", ...context },
			},
		]);
	});

	it("logs a consumer stop at error with the subject, durable and reason", () => {
		probe.consumerStopped({
			subject: "flume.orders",
			durable: "orders__workers",
			error: new Error("permission violation"),
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.broker.consumer_stopped",
				fields: {
					subject: "flume.orders",
					durable: "orders__workers",
					error: "permission violation",
				},
			},
		]);
	});

	it("logs a delivery gap at error with the stream, durable, window and count", () => {
		probe.deliveryGap({
			stream: "flume-orders",
			durable: "orders__audit__host-a",
			after: 4,
			through: 8,
			missed: 3,
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.broker.delivery_gap",
				fields: {
					stream: "flume-orders",
					durable: "orders__audit__host-a",
					after: 4,
					through: 8,
					missed: 3,
				},
			},
		]);
	});

	it("logs a consumer stall at error with the reason and both counts", () => {
		probe.consumerStalled({
			subject: "flume.orders",
			durable: "orders__workers",
			reason: "heartbeats_missed",
			occurrences: 4,
			consecutive: 2,
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.broker.consumer_stalled",
				fields: {
					subject: "flume.orders",
					durable: "orders__workers",
					reason: "heartbeats_missed",
					occurrences: 4,
					consecutive: 2,
				},
			},
		]);
	});

	it("logs a consumer degradation at warn for no_responders", () => {
		probe.consumerDegraded({
			subject: "flume.orders",
			durable: "orders__workers",
			reason: "no_responders",
			occurrences: 3,
		});

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.broker.consumer_degraded",
				fields: {
					subject: "flume.orders",
					durable: "orders__workers",
					reason: "no_responders",
					occurrences: 3,
				},
			},
		]);
	});

	it("logs a consumer degradation at warn for exceeded_limits", () => {
		probe.consumerDegraded({
			subject: "flume.orders",
			durable: "orders__workers",
			reason: "exceeded_limits",
			occurrences: 2,
		});

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.broker.consumer_degraded",
				fields: {
					subject: "flume.orders",
					durable: "orders__workers",
					reason: "exceeded_limits",
					occurrences: 2,
				},
			},
		]);
	});

	it("logs a consumer degradation at error for status_watch_failed", () => {
		probe.consumerDegraded({
			subject: "flume.orders",
			durable: "orders__workers",
			reason: "status_watch_failed",
			occurrences: 1,
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.broker.consumer_degraded",
				fields: {
					subject: "flume.orders",
					durable: "orders__workers",
					reason: "status_watch_failed",
					occurrences: 1,
				},
			},
		]);
	});

	it("stringifies a non-Error failure reason", () => {
		probe.deliveryFailed({
			name: "ThrownValue",
			message: "plain string reason",
			subject: "flume.orders",
			durable: "orders__workers",
			stage: "pull",
			dispatchEntered: false,
		});

		expect(logger.lines[0].fields).toEqual({
			error: "plain string reason",
			subject: "flume.orders",
			durable: "orders__workers",
			stage: "pull",
			dispatchEntered: false,
		});
	});
});
