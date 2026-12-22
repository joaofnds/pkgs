import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
	Flume,
	PublishUnknownError,
	Retention,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { FaultProxy, outcomeOf, pollUntil } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { redisBroker } from "../src/index";
import { topicStreamKey } from "../src/redis-keys";
import { rejectionOf } from "../src/test-support/rejection-of";
import { brokerUrl } from "./broker-url";

const systemClock = new SystemClock();
const random = new SystemRandom();
const HOUR_MS = 60 * 60 * 1000;

describe("RedisBroker retry after an unknown emit", () => {
	let inspector: ReturnType<typeof createClient>;
	let flumes: Flume[] = [];

	beforeAll(async () => {
		inspector = createClient({ url: brokerUrl() });
		await inspector.connect();
	});

	afterAll(() => inspector.destroy());

	afterEach(async () => {
		await Promise.all(flumes.map((flume) => flume.stop()));
		flumes = [];
	});

	it("stores an event once when a retry after a reconnect repeats the id of an emit that went unknown with deduplication on", async () => {
		using proxy = await FaultProxy.start(brokerUrl());
		const topic = `orders.${random.id()}`;
		const flume = new Flume({
			namespace: "billing",
			broker: redisBroker({ url: proxy.url, deduplication: true }),
			probe: new FakeProbe(),
			publishDeadlineMs: 1_000,
		});
		flumes.push(flume);
		flume.topic(topic, {
			retention: Retention.window({ maxAgeMs: HOUR_MS }),
		});
		await flume.start();
		const repliesDropped = proxy.dropRepliesAfter("XADD");

		const first = await rejectionOf(flume.emit(topic, 1, { id: "order-1" }));
		await repliesDropped;
		const storedBeforeRetry = await inspector.xLen(
			topicStreamKey(new Topic(topic)),
		);
		proxy.sever();
		await pollUntil(
			"a retry after the reconnect is stored",
			async () =>
				(await outcomeOf(flume.emit(topic, 1, { id: "order-1" }))) === "stored",
			10_000,
			systemClock,
		);

		expect({
			first,
			storedBeforeRetry,
			stored: await inspector.xLen(topicStreamKey(new Topic(topic))),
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
