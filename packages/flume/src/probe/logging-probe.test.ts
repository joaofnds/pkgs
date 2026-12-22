import { beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode } from "../domain/delivery-mode";
import { Topic } from "../domain/topic";
import {
	DeliveryObservation,
	GapObservation,
	ParkedExpiryObservation,
	SubscriptionObservation,
} from "../ports/probe";
import { LoggingProbe } from "./logging-probe";
import { ProbeLogger } from "./probe-logger";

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

const topic = new Topic("user.created");
const sub: SubscriptionObservation = {
	topic: topic.name,
	namespace: "svc",
	name: "send-email",
	delivery: DeliveryMode.Competing,
};

function message(deliveryCount = 1): DeliveryObservation {
	return { topic: topic.name, id: "1718-0", deliveryCount };
}

describe(LoggingProbe, () => {
	let logger: RecordingLogger;
	let probe: LoggingProbe;

	beforeEach(() => {
		logger = new RecordingLogger();
		probe = new LoggingProbe(logger);
	});

	it("attributes unconfirmed broadcast settlement to the affected member", () => {
		const unconfirmedFor = (instanceId: string) =>
			probe.ackFailed(
				{ ...sub, delivery: DeliveryMode.Broadcast },
				{ ...message(), instanceId, stage: "nack" },
				{ name: "TimeoutError", message: "reply lost" },
			);

		unconfirmedFor("east");
		unconfirmedFor("west");

		expect(logger.lines.map((line) => line.fields.instanceId)).toEqual([
			"east",
			"west",
		]);
	});

	it("logs a publish at info with the topic", () => {
		probe.published(topic);

		expect(logger.lines).toEqual([
			{
				level: "info",
				event: "flume.published",
				fields: { topic: "user.created" },
			},
		]);
	});

	it("logs a publish failure at error with the topic, class, cause and message", () => {
		probe.publishFailed(topic, {
			name: "PublishRefusedError",
			reason: "disconnected",
			message: "publish refused: disconnected",
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.publish_failed",
				fields: {
					topic: "user.created",
					error: "PublishRefusedError",
					reason: "disconnected",
					message: "publish refused: disconnected",
				},
			},
		]);
	});

	it("logs a handled message at info with subscription, delivery, and timing context", () => {
		probe.handled(sub, message(2), {
			handlerDurationMs: 8,
			endToEndLatencyMs: 42,
		});

		expect(logger.lines).toEqual([
			{
				level: "info",
				event: "flume.handled",
				fields: {
					subscription: "send-email",
					namespace: "svc",
					topic: "user.created",
					id: "1718-0",
					deliveryCount: 2,
					handlerDurationMs: 8,
					endToEndLatencyMs: 42,
				},
			},
		]);
	});

	it("logs a failure at warn with the error message and where it was thrown", () => {
		probe.failed(sub, message(), {
			name: "TypeError",
			message: "handler blew up",
			stack: "TypeError: handler blew up\n    at charge (charge.ts:12:9)",
		});

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.failed",
				fields: {
					subscription: "send-email",
					namespace: "svc",
					topic: "user.created",
					id: "1718-0",
					deliveryCount: 1,
					error: "handler blew up",
					stack: "TypeError: handler blew up\n    at charge (charge.ts:12:9)",
				},
			},
		]);
	});

	it("logs the stage of a failure the handler never reached", () => {
		probe.failed(
			sub,
			{ ...message(), stage: "envelope", handlerInvoked: false },
			{ name: "InvalidEnvelopeError", message: "malformed frame" },
		);

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.failed",
				fields: {
					subscription: "send-email",
					namespace: "svc",
					topic: "user.created",
					id: "1718-0",
					deliveryCount: 1,
					stage: "envelope",
					handlerInvoked: false,
					error: "malformed frame",
				},
			},
		]);
	});

	it("logs an ack failure at warn with the error message", () => {
		probe.ackFailed(sub, message(2), new Error("write client is closed"));

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.ack_failed",
				fields: {
					subscription: "send-email",
					namespace: "svc",
					topic: "user.created",
					id: "1718-0",
					deliveryCount: 2,
					error: "write client is closed",
				},
			},
		]);
	});

	it("logs a topology drift at error with the field and both values", () => {
		probe.topologyDrift({
			topic: "orders",
			field: "max_msgs",
			declared: -1,
			actual: 1_000,
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.topology_drift",
				fields: {
					topic: "orders",
					field: "max_msgs",
					declared: -1,
					actual: 1_000,
				},
			},
		]);
	});

	it("logs an ended subscription at error with its reason and the cause's message", () => {
		probe.subscriptionEnded({
			reason: "failed",
			topic: "orders",
			subscription: "charge",
			cause: { name: "Error", message: "connection reset" },
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.subscription_ended",
				fields: {
					reason: "failed",
					topic: "orders",
					subscription: "charge",
					cause: "connection reset",
				},
			},
		]);
	});

	it("logs an ended subscription without a cause when it ended without one", () => {
		probe.subscriptionEnded({
			reason: "retired",
			topic: "orders",
			subscription: "charge",
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.subscription_ended",
				fields: { reason: "retired", topic: "orders", subscription: "charge" },
			},
		]);
	});

	it("logs a failed topology re-read at error with the entry and the cause's message", () => {
		probe.topologyRereadFailed({
			topic: "orders",
			namespace: "billing",
			subscription: "charge",
			cause: { name: "Error", message: "connection reset" },
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.topology_reread_failed",
				fields: {
					topic: "orders",
					namespace: "billing",
					subscription: "charge",
					cause: "connection reset",
				},
			},
		]);
	});

	it("logs a failed read at error with the subscription and the error's message", () => {
		probe.readFailed(
			{
				topic: "orders",
				namespace: "billing",
				name: "charge",
				delivery: DeliveryMode.Broadcast,
				instanceId: "0000000000000001",
			},
			{ name: "Error", message: "LOADING the dataset is loading" },
		);

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.read_failed",
				fields: {
					subscription: "charge",
					namespace: "billing",
					topic: "orders",
					instanceId: "0000000000000001",
					error: "LOADING the dataset is loading",
				},
			},
		]);
	});

	it("logs a failed sweep step at error with the topic and the error's message", () => {
		probe.sweepFailed(
			{ name: "orders" },
			{ name: "Error", message: "NOPERM XTRIM" },
		);

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.sweep_failed",
				fields: { topic: "orders", error: "NOPERM XTRIM" },
			},
		]);
	});

	it("logs a refused sweep step at error with the refusal's reason", () => {
		probe.sweepFailed(
			{ name: "orders" },
			{
				name: "SweepRefusedError",
				message: "sweep refused: memory",
				reason: "memory",
			},
		);

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.sweep_failed",
				fields: {
					topic: "orders",
					error: "sweep refused: memory",
					reason: "memory",
				},
			},
		]);
	});

	it("logs a gap at error with the subscription, its cause, count and bound", () => {
		const gap: GapObservation = {
			topic: "orders",
			namespace: "billing",
			subscription: "charge",
			cause: "never-delivered",
			count: 3,
			bound: "atMost",
		};

		probe.gap(gap);

		expect(logger.lines).toEqual([
			{ level: "error", event: "flume.gap", fields: { ...gap } },
		]);
	});

	it("logs expired parked messages at error with the subscription, count and bound", () => {
		const expiry: ParkedExpiryObservation = {
			topic: "orders",
			namespace: "billing",
			subscription: "charge",
			count: 4,
			bound: "unknown",
		};

		probe.parkedExpired(expiry);

		expect(logger.lines).toEqual([
			{ level: "error", event: "flume.parked_expired", fields: { ...expiry } },
		]);
	});

	it("logs a parking at error with its cause", () => {
		probe.parked(sub, message(4), "exhausted");

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.parked",
				fields: {
					subscription: "send-email",
					namespace: "svc",
					topic: "user.created",
					id: "1718-0",
					deliveryCount: 4,
					cause: "exhausted",
				},
			},
		]);
	});

	it("logs a dropped broadcast delivery at error with its cause", () => {
		probe.dropped(sub, message(4), "exhausted");

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.dropped",
				fields: {
					subscription: "send-email",
					namespace: "svc",
					topic: "user.created",
					id: "1718-0",
					deliveryCount: 4,
					cause: "exhausted",
				},
			},
		]);
	});

	it("logs a failed parking at error with its error", () => {
		probe.parkFailed(sub, message(4), new Error("parking stream is full"));

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.park_failed",
				fields: {
					subscription: "send-email",
					namespace: "svc",
					topic: "user.created",
					id: "1718-0",
					deliveryCount: 4,
					error: "parking stream is full",
				},
			},
		]);
	});
});
