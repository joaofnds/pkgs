import { beforeEach, describe, expect, it } from "bun:test";

import { DeliveryMode } from "../domain/delivery-mode";
import { Topic } from "../domain/topic";
import {
	GapObservation,
	ParkedExpiryObservation,
	SubscriptionObservation,
} from "../ports/probe";
import { deliveryObservation } from "../test-support/delivery-observation";
import { RecordingLogger } from "../test-support/recording-logger";
import { LoggingProbe } from "./logging-probe";

const topic = new Topic("user.created");
const sub: SubscriptionObservation = {
	topic: topic.name,
	namespace: "svc",
	subscription: "send-email",
	delivery: DeliveryMode.Competing,
};

describe(LoggingProbe, () => {
	let logger: RecordingLogger;
	let probe: LoggingProbe;

	beforeEach(() => {
		logger = new RecordingLogger();
		probe = new LoggingProbe(logger);
	});

	it("writes nothing for a publish", () => {
		probe.published(topic);

		expect(logger.lines).toEqual([]);
	});

	it("logs a publish failure at error with the topic, the event, the error's message and the reason", () => {
		probe.publishFailed(topic, {
			name: "PublishRefusedError",
			reason: "disconnected",
			message: "publish refused: disconnected",
			eventId: "order-42",
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.publish_failed",
				fields: {
					topic: "user.created",
					eventId: "order-42",
					error: "publish refused: disconnected",
					reason: "disconnected",
				},
			},
		]);
	});

	it("writes nothing for a handled message", () => {
		probe.handled(sub, deliveryObservation(2), {
			handlerDurationMs: 8,
			endToEndLatencyMs: 42,
		});

		expect(logger.lines).toEqual([]);
	});

	it("logs a failure at warn with the error message, where it was thrown and how long the handler ran", () => {
		probe.failed(sub, deliveryObservation(), {
			name: "TypeError",
			message: "handler blew up",
			stack: "TypeError: handler blew up\n    at charge (charge.ts:12:9)",
			handlerDurationMs: 30,
		});

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.failed",
				fields: {
					subscription: "send-email",
					namespace: "svc",
					topic: "user.created",
					messageId: "1718-0",
					deliveryCount: 1,
					stage: "handler",
					handlerInvoked: true,
					error: "handler blew up",
					stack: "TypeError: handler blew up\n    at charge (charge.ts:12:9)",
					handlerDurationMs: 30,
				},
			},
		]);
	});

	it("logs a failure with the stack of each of its causes", () => {
		probe.failed(sub, deliveryObservation(), {
			name: "Error",
			message: "charge failed",
			stack: "Error: charge failed\n    at charge (charge.ts:12:9)",
			cause: {
				name: "Error",
				message: "card service unavailable",
				stack: "Error: card service unavailable\n    at post (http.ts:4:2)",
				cause: { name: "ThrownValue", message: "socket closed" },
			},
		});

		expect(logger.lines[0].fields.stack).toBe(
			[
				"Error: charge failed",
				"    at charge (charge.ts:12:9)",
				"caused by: Error: card service unavailable",
				"    at post (http.ts:4:2)",
				"caused by: ThrownValue: socket closed",
			].join("\n"),
		);
	});

	it("logs the event of a delivery whose envelope was read", () => {
		const event = { eventId: "order-42", producer: "sales" };

		probe.parked(sub, { ...deliveryObservation(), ...event }, "exhausted");

		expect(logger.lines[0].fields).toMatchObject(event);
	});

	it("logs the stage of a failure the handler never reached", () => {
		probe.failed(
			sub,
			{ ...deliveryObservation(), stage: "envelope", handlerInvoked: false },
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
					messageId: "1718-0",
					deliveryCount: 1,
					stage: "envelope",
					handlerInvoked: false,
					error: "malformed frame",
					stack: "InvalidEnvelopeError: malformed frame",
				},
			},
		]);
	});

	it.each([
		["ack_failed", "ackFailed"],
		["hand_back_failed", "handBackFailed"],
		["lease_extension_failed", "leaseExtensionFailed"],
	] as const)("logs %s at warn with the error message", (event, report) => {
		probe[report](sub, deliveryObservation(2), {
			name: "Error",
			message: "write client is closed",
		});

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: `flume.${event}`,
				fields: {
					subscription: "send-email",
					namespace: "svc",
					topic: "user.created",
					messageId: "1718-0",
					deliveryCount: 2,
					stage: "handler",
					handlerInvoked: true,
					error: "write client is closed",
				},
			},
		]);
	});

	it("logs a topology drift at warn with the field and both values", () => {
		probe.topologyDrift({
			topic: "orders",
			field: "max_msgs",
			declared: -1,
			actual: 1_000,
		});

		expect(logger.lines).toEqual([
			{
				level: "warn",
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

	it("logs an ended subscription at error with its reason and the error's message", () => {
		probe.subscriptionEnded({
			reason: "failed",
			topic: "orders",
			namespace: "billing",
			subscription: "charge",
			delivery: DeliveryMode.Competing,
			cause: { name: "Error", message: "connection reset" },
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.subscription_ended",
				fields: {
					reason: "failed",
					topic: "orders",
					namespace: "billing",
					subscription: "charge",
					delivery: DeliveryMode.Competing,
					error: "connection reset",
				},
			},
		]);
	});

	it("logs a waiting subscription at warn with the reason", () => {
		probe.subscriptionWaiting({ ...sub, reason: "topic-not-declared" });

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.subscription_waiting",
				fields: { ...sub, reason: "topic-not-declared" },
			},
		]);
	});

	it("logs why the server refused the position a subscription waits for", () => {
		probe.subscriptionWaiting({
			...sub,
			reason: "position-refused",
			cause: { name: "TopologyWriteRefusedError", message: "out of memory" },
		});

		expect(logger.lines).toEqual([
			{
				level: "warn",
				event: "flume.subscription_waiting",
				fields: { ...sub, reason: "position-refused", error: "out of memory" },
			},
		]);
	});

	it("logs a failed topology re-read at error with the entry and the error's message", () => {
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
					error: "connection reset",
				},
			},
		]);
	});

	it("logs a failed read at error with the subscription and the error's message", () => {
		probe.readFailed(
			{
				topic: "orders",
				namespace: "billing",
				subscription: "charge",
				delivery: DeliveryMode.Broadcast,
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
		probe.parked(sub, deliveryObservation(4), "exhausted");

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.parked",
				fields: {
					subscription: "send-email",
					namespace: "svc",
					topic: "user.created",
					messageId: "1718-0",
					deliveryCount: 4,
					stage: "handler",
					handlerInvoked: true,
					cause: "exhausted",
				},
			},
		]);
	});

	it("logs a dropped broadcast delivery at error with its cause", () => {
		probe.dropped(
			{ ...sub, delivery: DeliveryMode.Broadcast },
			deliveryObservation(4),
			"exhausted",
		);

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.dropped",
				fields: {
					subscription: "send-email",
					namespace: "svc",
					topic: "user.created",
					messageId: "1718-0",
					deliveryCount: 4,
					stage: "handler",
					handlerInvoked: true,
					cause: "exhausted",
				},
			},
		]);
	});

	it("logs a failed parking at error with its error", () => {
		probe.parkFailed(sub, deliveryObservation(4), {
			name: "Error",
			message: "parking stream is full",
		});

		expect(logger.lines).toEqual([
			{
				level: "error",
				event: "flume.park_failed",
				fields: {
					subscription: "send-email",
					namespace: "svc",
					topic: "user.created",
					messageId: "1718-0",
					deliveryCount: 4,
					stage: "handler",
					handlerInvoked: true,
					error: "parking stream is full",
				},
			},
		]);
	});

	it("attributes a failed broadcast hand-back to the affected instance", () => {
		const broadcast = { ...sub, delivery: DeliveryMode.Broadcast };
		const reply = { name: "TimeoutError", message: "reply lost" };

		probe.handBackFailed(
			broadcast,
			{ ...deliveryObservation(), instanceId: "east", stage: "nack" },
			reply,
		);
		probe.handBackFailed(
			broadcast,
			{ ...deliveryObservation(), instanceId: "west", stage: "nack" },
			reply,
		);

		expect(logger.lines.map((line) => line.fields.instanceId)).toEqual([
			"east",
			"west",
		]);
	});

	describe("when a subscription ended without a cause", () => {
		it("logs it at error with its reason alone", () => {
			probe.subscriptionEnded({
				reason: "retired",
				topic: "orders",
				namespace: "billing",
				subscription: "charge",
				delivery: DeliveryMode.Competing,
			});

			expect(logger.lines).toEqual([
				{
					level: "error",
					event: "flume.subscription_ended",
					fields: {
						reason: "retired",
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						delivery: DeliveryMode.Competing,
					},
				},
			]);
		});
	});
});
