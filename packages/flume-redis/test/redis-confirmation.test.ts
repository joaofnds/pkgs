import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import { join } from "node:path";
import {
	Flume,
	PublishUnknownError,
	Retention,
	SystemRandom,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { pollUntil, RedisReplication } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { redisBroker } from "../src/index";
import { RedisConfirmation } from "../src/redis-broker-options";
import { monitored } from "./monitored-commands";
import { rejectionOf } from "./rejection-of";

const REPLICATION_FILE = join(__dirname, "..", "replication.yaml");
const HOUR_MS = 60 * 60 * 1000;
/** How long an emit stays unresolved while the replica is paused, well inside the 5 s a confirmation waits. */
const PAUSE_MS = 1_000;
/** Outlasts the confirmation's own 5 s wait, so the broker's answer arrives before the dispatcher's deadline. */
const PUBLISH_DEADLINE_MS = 10_000;

const random = new SystemRandom();

describe("RedisBroker confirmation", () => {
	let replication: RedisReplication;
	let primary: ReturnType<typeof createClient>;
	let flumes: Flume[];

	beforeAll(async () => {
		replication = await RedisReplication.start(REPLICATION_FILE, random);
		primary = createClient({ url: await replication.url("primary") });
		await primary.connect();
		await pollUntil(
			"the replica follows the primary",
			async () =>
				(await primary.info("replication")).includes("connected_slaves:1"),
			30_000,
		);
	}, 120_000);

	afterAll(async () => {
		primary.destroy();
		await replication[Symbol.asyncDispose]();
	});

	beforeEach(() => {
		flumes = [];
	});

	afterEach(async () => {
		await replication.resumeReplica().catch(() => {});
		await Promise.all(flumes.map((flume) => flume.stop()));
	});

	async function started(confirm: RedisConfirmation): Promise<{
		flume: Flume;
		topic: string;
	}> {
		const topic = `orders.${random.id()}`;
		const flume = new Flume({
			namespace: "billing",
			broker: redisBroker({ url: await replication.url("primary"), confirm }),
			probe: new FakeProbe(),
			publishDeadlineMs: PUBLISH_DEADLINE_MS,
		});
		flumes.push(flume);
		flume.topic(topic, {
			retention: Retention.window({ maxAgeMs: HOUR_MS }),
		});
		await flume.start();
		return { flume, topic };
	}

	function settled(emit: Promise<void>): () => boolean {
		let done = false;
		emit.then(
			() => {
				done = true;
			},
			() => {
				done = true;
			},
		);
		return () => done;
	}

	it("resolves an emit under confirmation by one replica only once the paused replica resumes", async () => {
		const { flume, topic } = await started({ replicas: 1 });
		await replication.pauseReplica();

		const emit = flume.emit(topic, { order: 1 });
		const isSettled = settled(emit);
		await Bun.sleep(PAUSE_MS);
		const settledWhilePaused = isSettled();
		await replication.resumeReplica();

		expect(settledWhilePaused).toBe(false);
		expect(await emit).toBeUndefined();
	});

	it("waits for the append-only file on the connection that wrote an emit under confirmation by the disk", async () => {
		const { flume, topic } = await started("disk");

		const commands = await monitored(primary, () =>
			flume.emit(topic, { order: 1 }),
		);

		const written = commands.findIndex(({ args }) => args[0] === "XADD");
		const confirmed = commands.findIndex(
			(entry) => entry.args.join(" ") === "WAITAOF 1 0 5000",
		);
		expect(written).toBeGreaterThanOrEqual(0);
		expect(confirmed).toBeGreaterThan(written);
		expect(commands[confirmed]?.connection).toBe(commands[written]?.connection);
	});

	it("rejects an emit as unknown when fewer replicas than it asks for confirm it within 5 s", async () => {
		const { flume, topic } = await started({ replicas: 2 });

		const startedAt = performance.now();
		const rejection = await rejectionOf(flume.emit(topic, { order: 1 }));
		const elapsedMs = performance.now() - startedAt;

		expect(elapsedMs).toBeLessThan(PUBLISH_DEADLINE_MS);
		expect(rejection).toEqual(
			expect.objectContaining({
				constructor: PublishUnknownError,
				reason: "deadline",
			}),
		);
	}, 20_000);
});
