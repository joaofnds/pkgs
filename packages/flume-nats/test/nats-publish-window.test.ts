import { describe, expect, it } from "bun:test";
import { Retention, SystemClock, SystemRandom, Topic } from "@joaofnds/flume";
import {
	FaultProxy,
	pollUntil,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { TimeoutError } from "@nats-io/transport-node";
import { NatsBroker } from "../src/nats-broker";
import { topicSubject } from "../src/nats-names";
import { PUBLISH_REQUEST_TIMEOUT_MS } from "../src/repeated-while-in-process";
import { brokerUrl } from "./broker-url";
import { emitOutcome } from "./support/emit-outcome";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { OpenedFlumes } from "./support/opened-flumes";
import { windowHeldPastItsDeadline } from "./support/window-held-past-its-deadline";

const systemClock = new SystemClock();
const random = new SystemRandom();
const HOUR_MS = 60 * 60 * 1000;

describe(NatsBroker, () => {
	describe.concurrent("publish window", () => {
		it("resolves an emit whose acknowledgement arrives past the client's default request timeout but inside the publish deadline", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using flumes = new OpenedFlumes();
			const topic = `orders.${random.id()}`;
			const flume = flumes.open({
				broker: { servers: [proxy.url] },
				publishDeadlineMs: 10_000,
			});
			flume.topic(topic, {
				retention: Retention.window({ maxAgeMs: HOUR_MS }),
			});
			await flume.start();
			await using witness = await JetStreamInspector.connect({
				servers: proxy.url,
			});
			const stalled = proxy.stallOn(topicSubject(new Topic(topic)));

			const emit = emitOutcome(flume.emit(topic, 1));
			await stalled;
			const underTheDefault = await rejectionOf(
				witness.client.publish(topicSubject(new Topic(topic)), "witness"),
			);
			proxy.resume();

			expect({ underTheDefault, emit: await emit }).toEqual({
				underTheDefault: expect.any(TimeoutError),
				emit: "stored",
			});
		});

		it("holds the window slots of emits that went unknown until a flush round trip completes after their requests time out", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using flumes = new OpenedFlumes();
			const topic = `orders.${random.id()}`;
			const flume = flumes.open({
				broker: { servers: [proxy.url] },
				publishDeadlineMs: 1_000,
			});
			flume.topic(topic, {
				retention: Retention.window({ maxAgeMs: HOUR_MS }),
			});
			await flume.start();
			await using witness = await JetStreamInspector.connect({
				servers: proxy.url,
			});
			const unknown = await windowHeldPastItsDeadline(proxy, flume, topic);
			const pastTheRequests = await rejectionOf(
				witness.client.publish(topicSubject(new Topic(topic)), "witness", {
					timeout: PUBLISH_REQUEST_TIMEOUT_MS,
				}),
			);

			const whileStalled = await emitOutcome(flume.emit(topic, "late"));
			proxy.resume();
			await pollUntil(
				"an emit is admitted once the flush round trip completes",
				async () =>
					(await emitOutcome(flume.emit(topic, "after"))) === "stored",
				5_000,
				systemClock,
			);

			expect({
				unknown: new Set(unknown),
				pastTheRequests,
				whileStalled,
			}).toEqual({
				unknown: new Set(["unknown deadline"]),
				pastTheRequests: expect.any(TimeoutError),
				whileStalled: "window-full",
			});
		});

		it("releases the window slots of emits that went unknown once the client dials again", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using flumes = new OpenedFlumes();
			const topic = `orders.${random.id()}`;
			const flume = flumes.open({
				broker: { servers: [proxy.url] },
				publishDeadlineMs: 1_000,
			});
			flume.topic(topic, {
				retention: Retention.window({ maxAgeMs: HOUR_MS }),
			});
			await flume.start();
			await using witness = await JetStreamInspector.connect({
				servers: proxy.url,
			});
			await windowHeldPastItsDeadline(proxy, flume, topic);
			const pastTheRequests = await rejectionOf(
				witness.client.publish(topicSubject(new Topic(topic)), "witness", {
					timeout: PUBLISH_REQUEST_TIMEOUT_MS,
				}),
			);
			const whileStalled = await emitOutcome(flume.emit(topic, "late"));

			proxy.sever();
			proxy.resume();
			await pollUntil(
				"an emit is admitted once the client dials again",
				async () =>
					(await emitOutcome(flume.emit(topic, "after"))) === "stored",
				10_000,
				systemClock,
			);

			expect({ pastTheRequests, whileStalled }).toEqual({
				pastTheRequests: expect.any(TimeoutError),
				whileStalled: "window-full",
			});
		}, 30_000);
	});
});
