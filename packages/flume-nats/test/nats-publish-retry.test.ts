import { describe, expect, it } from "bun:test";
import {
	PublishUnknownError,
	Retention,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import {
	FaultProxy,
	outcomeOf,
	pollUntil,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { NatsBroker } from "../src/nats-broker";
import { topicStreamName, topicSubject } from "../src/nats-names";
import { brokerUrl } from "./broker-url";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { OpenedFlumes } from "./support/opened-flumes";

const systemClock = new SystemClock();
const random = new SystemRandom();
const HOUR_MS = 60 * 60 * 1000;

describe(NatsBroker, () => {
	describe("retry after an unknown emit", () => {
		it("stores an event once when a retry after a reconnect repeats the id of an emit that went unknown with deduplication on", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using flumes = new OpenedFlumes();
			await using inspector = await JetStreamInspector.connect();
			const topic = `orders.${random.id()}`;
			const stream = topicStreamName(new Topic(topic));
			const flume = flumes.open({
				broker: { servers: [proxy.url], deduplication: true },
				publishDeadlineMs: 1_000,
			});
			flume.topic(topic, {
				retention: Retention.window({ maxAgeMs: HOUR_MS }),
			});
			await flume.start();
			const repliesDropped = proxy.dropRepliesAfter(
				topicSubject(new Topic(topic)),
			);

			const first = await rejectionOf(flume.emit(topic, 1, { id: "order-1" }));
			await repliesDropped;
			const beforeRetry = await inspector.manager.streams.info(stream);
			proxy.sever();
			await pollUntil(
				"a retry after the reconnect is stored",
				async () =>
					(await outcomeOf(flume.emit(topic, 1, { id: "order-1" }))) ===
					"stored",
				10_000,
				systemClock,
			);

			const afterRetry = await inspector.manager.streams.info(stream);

			expect({
				first,
				storedBeforeRetry: beforeRetry.state.messages,
				stored: afterRetry.state.messages,
			}).toEqual({
				first: expect.objectContaining({
					constructor: PublishUnknownError,
					reason: "deadline",
				}),
				storedBeforeRetry: 1,
				stored: 1,
			});
		});
	});
});
