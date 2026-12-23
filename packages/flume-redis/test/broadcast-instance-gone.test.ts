import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	EventHandler,
	Flume,
	Retention,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import {
	FakeProbe,
	MIN_LEASE_MS,
	RecordingHandler,
	sweepPeriodMs,
} from "@joaofnds/flume/testing";
import {
	FaultProxy,
	HeldHandler,
	pollUntil,
} from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { redisBroker } from "../src/index";
import { topicStreamKey } from "../src/redis-keys";
import { brokerUrl } from "./broker-url";
import { uniqueTopic } from "./support/unique-topic";

const AGE_MS = 60_000;
const THRESHOLD_MS = 3 * MIN_LEASE_MS;
const REMOVED_WITHIN_MS = THRESHOLD_MS + 4 * sweepPeriodMs(AGE_MS);
const GONE_INSTANCE = "00000000deadbeef";
const NEVER_READ_INSTANCE = "00000000ceadbeef";

const systemClock = new SystemClock();

describe.concurrent(
	"RedisBroker when a broadcast instance is gone without stopping",
	() => {
		let inspector: ReturnType<typeof createClient>;

		beforeAll(async () => {
			inspector = createClient({ url: brokerUrl() });
			await inspector.connect();
		});

		afterAll(() => inspector.destroy());

		function refreshingCache({
			topic,
			url = brokerUrl(),
			handler = new RecordingHandler(),
			probe = new FakeProbe(),
			slots,
		}: {
			readonly topic: Topic;
			readonly url?: string;
			readonly handler?: EventHandler;
			readonly probe?: FakeProbe;
			readonly slots?: number;
		}): Flume {
			const flume = new Flume({
				namespace: "billing",
				broker: redisBroker({ url }),
				probe,
			});
			flume.topic(topic.name, {
				retention: Retention.window({ maxAgeMs: AGE_MS }),
			});
			flume.on(topic.name, "refresh-cache", handler, {
				delivery: DeliveryMode.Broadcast,
				leaseMs: MIN_LEASE_MS,
				slots,
			});
			return flume;
		}

		function groupOfInstance(instanceId: string): string {
			return `billing:refresh-cache:b:${instanceId}`;
		}

		/** The group an instance left behind while its one read waited on the server. */
		async function leftReading(
			topic: Topic,
			instanceId: string,
		): Promise<string> {
			const key = topicStreamKey(topic);
			const group = groupOfInstance(instanceId);
			await inspector.xGroupCreate(key, group, "$");
			await inspector.xReadGroup(group, instanceId, { key, id: ">" });
			return group;
		}

		async function leftUnread(
			topic: Topic,
			instanceId: string,
		): Promise<string> {
			const group = groupOfInstance(instanceId);
			await inspector.xGroupCreate(topicStreamKey(topic), group, "$");
			return group;
		}

		async function groupsOf(topic: Topic): Promise<string[]> {
			const groups = await inspector.xInfoGroups(topicStreamKey(topic));
			return groups.map(({ name }) => String(name)).sort();
		}

		it("destroys its position's group once two observations a threshold apart show it idle, and never the group of a live instance blocked in a read", async () => {
			await using running = new AsyncDisposableStack();
			const topic = uniqueTopic();
			const probes = [new FakeProbe(), new FakeProbe()];
			const live = probes.map((probe) =>
				running.adopt(refreshingCache({ topic, probe }), (flume) =>
					flume.stop(),
				),
			);
			await Promise.all(live.map((flume) => flume.start()));
			const read = await leftReading(topic, GONE_INSTANCE);
			const neverRead = await leftUnread(topic, NEVER_READ_INSTANCE);
			const gone = systemClock.monotonicNow();

			await pollUntil(
				"the groups of the gone instances are destroyed",
				async () => {
					const groups = await groupsOf(topic);
					return !groups.includes(read) && !groups.includes(neverRead);
				},
				REMOVED_WITHIN_MS,
				systemClock,
			);

			expect({
				waitedAThreshold: systemClock.monotonicNow() - gone >= THRESHOLD_MS,
				groups: await groupsOf(topic),
				liveGaps: probes.flatMap((probe) => probe.gapCalls),
			}).toEqual({
				waitedAThreshold: true,
				groups: live.map((flume) => groupOfInstance(flume.instanceId)).sort(),
				liveGaps: [],
			});
		}, 90_000);

		it("destroys the group of every instance of a retired broadcast subscription, a gone instance's included", async () => {
			await using running = new AsyncDisposableStack();
			const topic = uniqueTopic();
			const live = running.adopt(refreshingCache({ topic }), (flume) =>
				flume.stop(),
			);
			await live.start();
			await leftUnread(topic, GONE_INSTANCE);
			const retiring = running.adopt(
				new Flume({
					namespace: "billing",
					broker: redisBroker({ url: brokerUrl() }),
					probe: new FakeProbe(),
				}),
				(flume) => flume.stop(),
			);

			await retiring.retire([
				{ topic: topic.name, subscription: "refresh-cache" },
			]);

			expect(await groupsOf(topic)).toEqual([]);
		});

		it("keeps the group of a live instance whose one slot stays busy past its threshold across a reconnect, and it delivers again once the slot frees", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using running = new AsyncDisposableStack();
			const topic = uniqueTopic();
			const handler = new HeldHandler();
			const probes = [new FakeProbe(), new FakeProbe()];
			const busy = running.adopt(
				refreshingCache({
					topic,
					url: proxy.url,
					handler,
					probe: probes[0],
					slots: 1,
				}),
				(flume) => flume.stop(),
			);
			const observer = running.adopt(
				refreshingCache({ topic, probe: probes[1] }),
				(flume) => flume.stop(),
			);
			await Promise.all([busy.start(), observer.start()]);
			await busy.emit(topic.name, "refresh");
			await pollUntil(
				"the slot is held",
				() => handler.running === 1,
				5_000,
				systemClock,
			);

			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the busy instance reads disconnected",
				() => !busy.status().connected,
				5_000,
				systemClock,
			);
			await pollUntil(
				"an extension is refused while disconnected",
				() =>
					probes[0].ackFailedCalls.some(({ msg }) => msg.stage === "extend"),
				5_000,
				systemClock,
			);
			proxy.acceptNew();
			await pollUntil(
				"the busy instance reads connected again",
				() => busy.status().connected,
				10_000,
				systemClock,
			);
			const gone = await leftReading(topic, GONE_INSTANCE);

			await pollUntil(
				"the group of the gone instance is destroyed",
				async () => !(await groupsOf(topic)).includes(gone),
				REMOVED_WITHIN_MS,
				systemClock,
			);
			const groups = await groupsOf(topic);
			handler.release();
			await busy.emit(topic.name, "refresh again");

			await pollUntil(
				"the next message is delivered",
				() => handler.running === 2,
				10_000,
				systemClock,
			);
			await busy.stop();
			expect({
				kept: groups.includes(groupOfInstance(busy.instanceId)),
				gaps: probes.flatMap((probe) => probe.gapCalls),
			}).toEqual({ kept: true, gaps: [] });
		}, 90_000);
	},
);
