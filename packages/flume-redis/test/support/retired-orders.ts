import { expect } from "bun:test";
import {
	DeliveryMode,
	Flume,
	Retention,
	SubscriptionHealth,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import {
	FakeClock,
	FakeProbe,
	FakeRandom,
	RecordingHandler,
} from "@joaofnds/flume/testing";
import { ParkingHandler, pollUntil } from "@joaofnds/flume-test-support";
import { REDELIVERY_CHECK_PERIOD_MS } from "../../src/redelivery-check";
import { READ_BLOCK_MS } from "../../src/redis-connection";
import {
	gapsKey,
	subscriptionEntryKey,
	subscriptionIndexKey,
	topicEntryKey,
	topicStreamKey,
} from "../../src/redis-keys";
import { BillingInstances } from "./billing-instances";
import { billingSubscription } from "./billing-subscription";
import { InspectedServer } from "./inspected-server";
import { uniqueTopic } from "./unique-topic";

const MAX_AGE_MS = 60_000;
/** The delay of each sweep under `FakeRandom(0)`: the shortest share of the period, 80%, where the period is a tenth of the age. */
const ONE_PERIOD_MS = 0.8 * (MAX_AGE_MS / 10);
const DEDUPLICATION_WINDOW_MS = 1_000;
const SETTLES_WITHIN_MS = 5_000;
const REDRIVEN_WITHIN_MS = READ_BLOCK_MS + SETTLES_WITHIN_MS;

export class RetiredOrders {
	readonly entryKeys: readonly string[];
	readonly recordKeys: readonly string[];
	private readonly topic: Topic = uniqueTopic();
	private readonly retention = Retention.window({ maxAgeMs: MAX_AGE_MS });
	private readonly randomness = new FakeRandom(0);
	private readonly systemClock = new SystemClock();

	constructor(
		private readonly server: InspectedServer,
		private readonly instances: BillingInstances,
	) {
		this.entryKeys = [
			topicEntryKey(this.topic),
			subscriptionEntryKey(billingSubscription(this.topic, "charge")),
			subscriptionEntryKey(billingSubscription(this.topic, "refresh-cache")),
		].sort();
		this.recordKeys = [
			...this.entryKeys,
			subscriptionIndexKey(this.topic),
		].sort();
	}

	async use(): Promise<void> {
		const clock = new FakeClock();
		const probe = new FakeProbe();
		const current = this.currentVersion(clock, probe);

		await current.declare();
		await this.sweepWithAGap();
		await current.start();
		await this.parkRedriveAndParkAgain(current, { clock, probe });
		await this.instances.stop();
	}

	async retire(): Promise<void> {
		await this.open(new FakeClock(), new FakeProbe()).retire([
			{ topic: this.topic.name, subscription: "charge" },
			{ topic: this.topic.name, subscription: "refresh-cache" },
			{ topic: this.topic.name },
		]);
	}

	previousVersion(): {
		readonly flume: Flume;
		readonly subscriptions: readonly SubscriptionHealth[];
	} {
		const flume = this.open(new FakeClock(), new FakeProbe());

		flume.topic(this.topic.name, { retention: this.retention });

		const subscriptions = [
			flume.on(
				{ topic: this.topic.name, subscription: "charge" },
				new RecordingHandler(),
			),
			flume.on(
				{ topic: this.topic.name, subscription: "refresh-cache" },
				new RecordingHandler(),
				{
					delivery: DeliveryMode.Broadcast,
				},
			),
		];

		return { flume, subscriptions };
	}

	keys(): Promise<string[]> {
		return this.server.keysOf(this.topic);
	}

	async untilOnlyRecordLeft(): Promise<void> {
		await this.until(
			"the publish markers and acknowledged trim throttles expire",
			async () => (await this.keys()).length === this.recordKeys.length,
		);
	}

	private open(clock: FakeClock, probe: FakeProbe): Flume {
		return this.instances.open(
			{ deduplication: true },
			{ clock, probe, random: this.randomness },
		);
	}

	private currentVersion(clock: FakeClock, probe: FakeProbe): Flume {
		const flume = this.open(clock, probe);

		flume.topic(this.topic.name, {
			retention: this.retention,
			deduplicationWindowMs: DEDUPLICATION_WINDOW_MS,
		});
		flume.on(
			{ topic: this.topic.name, subscription: "charge" },
			new ParkingHandler(),
			{
				from: "retained",
			},
		);
		flume.on(
			{ topic: this.topic.name, subscription: "refresh-cache" },
			new RecordingHandler(),
			{
				delivery: DeliveryMode.Broadcast,
			},
		);

		return flume;
	}

	private async sweepWithAGap(): Promise<void> {
		const clock = new FakeClock();
		const probe = new FakeProbe();
		const sweeping = this.open(clock, probe);

		await this.server.streams.storeAt(topicStreamKey(this.topic), [1, 2]);
		sweeping.topic(this.topic.name, { retention: this.retention });
		await sweeping.start();

		clock.advance(ONE_PERIOD_MS);
		await this.until(
			"the sweep counts the removed entries as a gap",
			() => probe.gapCalls.length > 0,
		);
		expect(await this.server.client.exists(gapsKey(this.topic))).toBe(1);
	}

	private async parkRedriveAndParkAgain(
		current: Flume,
		{ clock, probe }: { readonly clock: FakeClock; readonly probe: FakeProbe },
	): Promise<void> {
		await current.emit(this.topic.name, { order: 1 }, { id: "order-1" });
		await current.emit(this.topic.name, { order: 1 }, { id: "order-1" });
		expect(await this.server.client.xLen(topicStreamKey(this.topic))).toBe(1);
		await this.until(
			"the charge parks the event",
			() => probe.parkedCalls.length === 1,
		);

		expect(
			await current.redrive(
				{ topic: this.topic.name, subscription: "charge" },
				{ limit: 10 },
			),
		).toEqual({ moved: 1, skipped: [] });
		clock.advance(REDELIVERY_CHECK_PERIOD_MS);
		await this.until(
			"the charge parks the redriven event again",
			() => probe.parkedCalls.length === 2,
			REDRIVEN_WITHIN_MS,
		);
	}

	private until(
		condition: string,
		met: () => boolean | Promise<boolean>,
		withinMs = SETTLES_WITHIN_MS,
	): Promise<void> {
		return pollUntil(condition, met, withinMs, this.systemClock);
	}
}
