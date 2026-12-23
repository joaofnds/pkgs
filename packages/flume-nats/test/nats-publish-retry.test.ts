import { afterEach, describe, expect, it } from "bun:test";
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
import { jetstreamManager } from "@nats-io/jetstream";
import { connect, NatsConnection } from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { topicStreamName, topicSubject } from "../src/nats-names";
import { brokerUrl } from "./broker-url";
import { rejectionOf } from "./rejection-of";

const systemClock = new SystemClock();
const random = new SystemRandom();
const HOUR_MS = 60 * 60 * 1000;

describe("NatsBroker retry after an unknown emit", () => {
	let flumes: Flume[] = [];
	let inspector: NatsConnection | undefined;

	afterEach(async () => {
		await Promise.all(flumes.map((flume) => flume.stop()));
		flumes = [];
		await inspector?.close();
		inspector = undefined;
	});

	async function stored(topic: string): Promise<number> {
		inspector ??= await connect({ servers: brokerUrl() });
		const manager = await jetstreamManager(inspector);
		const info = await manager.streams.info(topicStreamName(new Topic(topic)));

		return info.state.messages;
	}

	it("stores an event once when a retry after a reconnect repeats the id of an emit that went unknown with deduplication on", async () => {
		using proxy = await FaultProxy.start(brokerUrl());
		const topic = `orders.${random.id()}`;
		const flume = new Flume({
			namespace: "billing",
			broker: natsBroker({
				servers: [proxy.url],
				replicas: 1,
				deduplication: true,
			}),
			probe: new FakeProbe(),
			publishDeadlineMs: 1_000,
		});
		flumes.push(flume);
		flume.topic(topic, {
			retention: Retention.window({ maxAgeMs: HOUR_MS }),
		});
		await flume.start();
		const repliesDropped = proxy.dropRepliesAfter(
			topicSubject(new Topic(topic)),
		);

		const first = await rejectionOf(flume.emit(topic, 1, { id: "order-1" }));
		await repliesDropped;
		const storedBeforeRetry = await stored(topic);
		proxy.sever();
		await pollUntil(
			"a retry after the reconnect is stored",
			async () =>
				(await outcomeOf(flume.emit(topic, 1, { id: "order-1" }))) === "stored",
			10_000,
			systemClock,
		);

		expect({ first, storedBeforeRetry, stored: await stored(topic) }).toEqual({
			first: expect.objectContaining({
				constructor: PublishUnknownError,
				reason: "deadline",
			}),
			storedBeforeRetry: 1,
			stored: 1,
		});
	});
});
