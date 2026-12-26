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
	rejectionOf,
	untilStored,
} from "@joaofnds/flume-test-support";
import { FakeClock } from "@joaofnds/flume/testing";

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

		it("stores the event once with deduplication on", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const topic = `orders.${random.id()}`;
			const clock = new FakeClock();
			const flume = instances.open(
				{ url: proxy.url, deduplication: true },
				{ clock, publishDeadlineMs: 1_000 },
			);
			flume.topic(topic, {
				retention: Retention.window({ maxAgeMs: HOUR_MS }),
			});
			await flume.start();
			const repliesDropped = proxy.dropRepliesAfter("XADD");

			const emitting = rejectionOf(flume.emit(topic, 1, { id: "order-1" }));
			await repliesDropped;
			clock.advance(1_000);
			const first = await emitting;
			const storedBeforeRetry = await server.client.xLen(
				topicStreamKey(new Topic(topic)),
			);
			proxy.sever();
			await untilStored(
				() => flume.emit(topic, 1, { id: "order-1" }),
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
