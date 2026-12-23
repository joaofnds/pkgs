import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
	Flume,
	PublishRefusedError,
	PublishUnknownError,
	Retention,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { pollUntil, RedisReplication } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { redisBroker } from "../../src/index";
import { topicStreamKey } from "../../src/redis-keys";
import { rejectionOf } from "../../src/test-support/rejection-of";
import { ServerFaults } from "../server-faults";

const REPLICATION_FILE = join(__dirname, "..", "..", "replication.yaml");
const HOUR_MS = 60 * 60 * 1000;
/** Outlasts the confirmation's own 5 s wait, so the broker's answer arrives before the dispatcher's deadline. */
const PUBLISH_DEADLINE_MS = 10_000;
const systemClock = new SystemClock();
const random = new SystemRandom();

describe("RedisBroker deduplicated retry over maxmemory", () => {
	let replication: RedisReplication;
	let primary: ReturnType<typeof createClient>;
	let flumes: Flume[] = [];

	beforeAll(async () => {
		replication = await RedisReplication.start(REPLICATION_FILE, random);
		primary = createClient({ url: await replication.url("primary") });
		await primary.connect();
		await pollUntil(
			"the replica finishes its first sync and follows the primary",
			async () =>
				/^slave0:.*state=online/m.test(await primary.info("replication")),
			30_000,
			systemClock,
		);
	}, 120_000);

	afterAll(async () => {
		primary.destroy();
		await replication[Symbol.asyncDispose]();
	});

	afterEach(async () => {
		await replication.resumeReplica();
		await Promise.all(flumes.map((flume) => flume.stop()));
		flumes = [];
	});

	async function started(topic: string): Promise<Flume> {
		const flume = new Flume({
			namespace: "billing",
			broker: redisBroker({
				url: await replication.url("primary"),
				confirm: { replicas: 1 },
				deduplication: true,
			}),
			probe: new FakeProbe(),
			publishDeadlineMs: PUBLISH_DEADLINE_MS,
		});

		flumes.push(flume);
		flume.topic(topic, {
			retention: Retention.window({ maxAgeMs: HOUR_MS }),
		});
		await flume.start();

		return flume;
	}

	it("refuses a retry from another instance under confirmation by one replica with reason memory while the replica is paused, storing nothing more", async () => {
		const topic = `orders.${random.id()}`;
		const flume = await started(topic);
		const other = await started(topic);
		await replication.pauseReplica();
		const first = await rejectionOf(
			flume.emit(topic, { order: 1 }, { id: "order-1" }),
		);
		await using _memory = await new ServerFaults(
			primary,
			systemClock,
		).overMaxmemory();

		const retry = await rejectionOf(
			other.emit(topic, { order: 1 }, { id: "order-1" }),
		);

		expect({
			first,
			retry,
			stored: await primary.xLen(topicStreamKey(new Topic(topic))),
		}).toEqual({
			first: expect.objectContaining({
				constructor: PublishUnknownError,
				reason: "deadline",
			}),
			retry: expect.objectContaining({
				constructor: PublishRefusedError,
				reason: "memory",
			}),
			stored: 1,
		});
	});
});
