import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import {
	DeliveryMode,
	EventHandler,
	Flume,
	PermanentFailure,
	Retention,
	SubscriptionAddress,
	SubscriptionHealth,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import {
	FakeClock,
	FakeProbe,
	FakeRandom,
	RecordingHandler,
} from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { redisBroker } from "../src/index";
import { REDELIVERY_CHECK_PERIOD_MS } from "../src/redelivery-check";
import { READ_BLOCK_MS } from "../src/redis-connection";
import {
	gapsKey,
	subscriptionEntryKey,
	topicEntryKey,
	topicStreamKey,
} from "../src/redis-keys";
import { brokerUrl } from "./broker-url";

const MAX_AGE_MS = 60_000;
/** The delay of each sweep under `FakeRandom(0)`: the shortest share of the period, 80%, where the period is a tenth of the age. */
const ONE_PERIOD_MS = 0.8 * (MAX_AGE_MS / 10);
/** The shortest deduplication window a topic declares, so its publish markers expire within the test. */
const DEDUPLICATION_WINDOW_MS = 1_000;
/** A sweep, a park and the expiry of a key that lasts a second each settle well within this. */
const SETTLES_WITHIN_MS = 5_000;
/** A consumer reads its redrive route after its topic read, which blocks for up to `READ_BLOCK_MS` of real time when the topic holds nothing new. */
const REDRIVEN_WITHIN_MS = READ_BLOCK_MS + SETTLES_WITHIN_MS;

const systemClock = new SystemClock();
const random = new SystemRandom();

class ParkingHandler implements EventHandler {
	async handle(): Promise<void> {
		throw new PermanentFailure("the order cannot be charged");
	}
}

describe("RedisBroker", () => {
	let inspector: ReturnType<typeof createClient>;
	const flumes: Flume[] = [];
	/** One source for every instance a test builds, so each draws its own instance id. */
	let randomness: FakeRandom;

	beforeEach(() => {
		randomness = new FakeRandom(0);
	});

	beforeAll(async () => {
		inspector = createClient({ url: brokerUrl() });
		await inspector.connect();
	});

	afterEach(async () => {
		await Promise.all(flumes.splice(0).map((flume) => flume.stop()));
	});

	afterAll(() => inspector.destroy());

	function instance({
		clock = new FakeClock(),
		probe = new FakeProbe(),
	}: { readonly clock?: FakeClock; readonly probe?: FakeProbe } = {}): Flume {
		const flume = new Flume({
			namespace: "billing",
			broker: redisBroker({ url: brokerUrl(), deduplication: true }),
			probe,
			clock,
			random: randomness,
		});
		flumes.push(flume);
		return flume;
	}

	async function keysOf(topic: Topic): Promise<string[]> {
		const keys: string[] = [];
		for await (const batch of inspector.scanIterator({
			MATCH: `flume:{${topic.name}}:*`,
		}))
			keys.push(...batch);
		return keys.sort();
	}

	async function stateOf(key: string): Promise<unknown> {
		const stored = await inspector.get(key);
		if (stored === null) throw new Error(`no record entry at ${key}`);
		return JSON.parse(stored).state;
	}

	describe("when a topic used every way is retired with its subscriptions", () => {
		const retention = Retention.window({ maxAgeMs: MAX_AGE_MS });
		let topic: Topic;
		let entries: string[];

		beforeEach(async () => {
			topic = new Topic(`orders.${random.id()}`);
			entries = [
				topicEntryKey(topic),
				subscriptionEntryKey(subscription("charge")),
				subscriptionEntryKey(subscription("refresh-cache")),
			].sort();
			await used();
			await retired();
		}, 30_000);

		function subscription(name: string): SubscriptionAddress {
			return new SubscriptionAddress({ topic, namespace: "billing", name });
		}

		function currentVersion(clock: FakeClock, probe: FakeProbe): Flume {
			const flume = instance({ clock, probe });
			flume.topic(topic.name, {
				retention,
				deduplicationWindowMs: DEDUPLICATION_WINDOW_MS,
			});
			flume.on(topic.name, "charge", new ParkingHandler(), {
				from: "retained",
			});
			flume.on(topic.name, "refresh-cache", new RecordingHandler(), {
				delivery: DeliveryMode.Broadcast,
			});
			return flume;
		}

		/** Stores two entries long ago, outside flume, which the sweep removes before the charge reads them. */
		async function sweptWithAGap(): Promise<void> {
			for (const order of [1, 2])
				await inspector.xAdd(topicStreamKey(topic), `${order}-0`, {
					envelope: `${order}`,
				});
			const clock = new FakeClock();
			const probe = new FakeProbe();
			const sweeping = instance({ clock, probe });
			sweeping.topic(topic.name, { retention });
			await sweeping.start();

			clock.advance(ONE_PERIOD_MS);
			await pollUntil(
				"the sweep counts the removed entries as a gap",
				() => probe.gapCalls.length > 0,
				SETTLES_WITHIN_MS,
				systemClock,
			);
			expect(await inspector.exists(gapsKey(topic))).toBe(1);
		}

		async function parkedRedrivenAndParkedAgain({
			current,
			clock,
			probe,
		}: {
			readonly current: Flume;
			readonly clock: FakeClock;
			readonly probe: FakeProbe;
		}): Promise<void> {
			await current.emit(topic.name, { order: 1 }, { id: "order-1" });
			await current.emit(topic.name, { order: 1 }, { id: "order-1" });
			expect(await inspector.xLen(topicStreamKey(topic))).toBe(1);
			await pollUntil(
				"the charge parks the event",
				() => probe.parkedCalls.length === 1,
				SETTLES_WITHIN_MS,
				systemClock,
			);

			expect(
				await current.redrive(topic.name, "charge", { limit: 10 }),
			).toEqual({ moved: 1, skipped: [] });
			clock.advance(REDELIVERY_CHECK_PERIOD_MS);
			await pollUntil(
				"the charge parks the redriven event again",
				() => probe.parkedCalls.length === 2,
				REDRIVEN_WITHIN_MS,
				systemClock,
			);
		}

		async function used(): Promise<void> {
			const clock = new FakeClock();
			const probe = new FakeProbe();
			const current = currentVersion(clock, probe);
			await current.declare();
			await sweptWithAGap();
			await current.start();
			await parkedRedrivenAndParkedAgain({ current, clock, probe });
			await Promise.all(flumes.splice(0).map((flume) => flume.stop()));
		}

		async function retired(): Promise<void> {
			await instance().retire([
				{ topic: topic.name, subscription: "charge" },
				{ topic: topic.name, subscription: "refresh-cache" },
				{ topic: topic.name },
			]);
		}

		function previousVersion(): {
			readonly flume: Flume;
			readonly subscriptions: readonly SubscriptionHealth[];
		} {
			const flume = instance();
			flume.topic(topic.name, { retention });
			const subscriptions = [
				flume.on(topic.name, "charge", new RecordingHandler()),
				flume.on(topic.name, "refresh-cache", new RecordingHandler(), {
					delivery: DeliveryMode.Broadcast,
				}),
			];
			return { flume, subscriptions };
		}

		async function onlyEntriesLeft(): Promise<void> {
			await pollUntil(
				"the publish markers and acknowledged trim throttles expire",
				async () => (await keysOf(topic)).length === entries.length,
				SETTLES_WITHIN_MS,
				systemClock,
			);
		}

		it("keeps its entries, each retired, beside nothing but publish markers and acknowledged trim throttles", async () => {
			const keys = await keysOf(topic);

			expect({
				entries: keys.filter((key) => entries.includes(key)),
				states: await Promise.all(entries.map(stateOf)),
				others: keys
					.filter((key) => !entries.includes(key))
					.filter((key) => !/:(emit|acktrim):/.test(key)),
			}).toEqual({
				entries,
				states: ["retired", "retired", "retired"],
				others: [],
			});
		});

		it("keeps only its entries once the publish markers and acknowledged trim throttles expire", async () => {
			await onlyEntriesLeft();

			expect(await keysOf(topic)).toEqual(entries);
		});

		it("ends each subscription of an instance of the previous version as retired", async () => {
			const previous = previousVersion();

			await previous.flume.start();

			expect(
				await Promise.all(
					previous.subscriptions.map((health) => health.terminal),
				),
			).toMatchObject([
				{ status: "terminal", reason: "retired" },
				{ status: "terminal", reason: "retired" },
			]);
		});

		it("lets an instance of the previous version create nothing", async () => {
			const previous = previousVersion();

			await previous.flume.start();
			await Promise.all(
				previous.subscriptions.map((health) => health.terminal),
			);
			await onlyEntriesLeft();

			expect(await keysOf(topic)).toEqual(entries);
		});
	});
});
