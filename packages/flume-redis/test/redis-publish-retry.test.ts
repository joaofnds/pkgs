import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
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
import { RedisBroker } from "../src/redis-broker";
import { topicStreamKey } from "../src/redis-keys";
import { brokerUrl } from "./broker-url";
import { BillingInstances } from "./support/billing-instances";
import { InspectedServer } from "./support/inspected-server";

const systemClock = new SystemClock();
const random = new SystemRandom();
const HOUR_MS = 60 * 60 * 1000;

describe(RedisBroker, () => {
	describe("retry after an unknown emit", () => {
		let server: InspectedServer;
		const instances = new BillingInstances();

		beforeAll(async () => {
			server = await InspectedServer.connect();
		});

		afterAll(() => server.disconnect());

		afterEach(() => instances.stop());

		it("stores an event once when a retry after a reconnect repeats the id of an emit that went unknown with deduplication on", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const topic = `orders.${random.id()}`;
			const flume = instances.open(
				{ url: proxy.url, deduplication: true },
				{ publishDeadlineMs: 1_000 },
			);
			flume.topic(topic, {
				retention: Retention.window({ maxAgeMs: HOUR_MS }),
			});
			await flume.start();
			const repliesDropped = proxy.dropRepliesAfter("XADD");

			const first = await rejectionOf(flume.emit(topic, 1, { id: "order-1" }));
			await repliesDropped;
			const storedBeforeRetry = await server.client.xLen(
				topicStreamKey(new Topic(topic)),
			);
			proxy.sever();
			await pollUntil(
				"a retry after the reconnect is stored",
				async () =>
					(await outcomeOf(flume.emit(topic, 1, { id: "order-1" }))) ===
					"stored",
				10_000,
				systemClock,
			);

			expect({
				first,
				storedBeforeRetry,
				stored: await server.client.xLen(topicStreamKey(new Topic(topic))),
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
