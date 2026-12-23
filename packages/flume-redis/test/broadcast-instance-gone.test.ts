import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Flume, SystemClock } from "@joaofnds/flume";
import {
	FakeProbe,
	MIN_LEASE_MS,
	sweepPeriodMs,
} from "@joaofnds/flume/testing";
import {
	FaultProxy,
	HeldHandler,
	pollUntil,
} from "@joaofnds/flume-test-support";
import { RedisBroker, redisBroker } from "../src/redis-broker";
import { brokerUrl } from "./broker-url";
import { CacheGroups } from "./support/cache-groups";
import { InspectedServer } from "./support/inspected-server";
import {
	CACHE_TOPIC_AGE_MS,
	refreshingCache,
} from "./support/refreshing-cache";
import { uniqueTopic } from "./support/unique-topic";

const THRESHOLD_MS = 3 * MIN_LEASE_MS;
const REMOVED_WITHIN_MS = THRESHOLD_MS + 4 * sweepPeriodMs(CACHE_TOPIC_AGE_MS);
const GONE_INSTANCE = "00000000deadbeef";
const NEVER_READ_INSTANCE = "00000000ceadbeef";

const systemClock = new SystemClock();

describe(RedisBroker, () => {
	describe.concurrent(
		"when a broadcast instance is gone without stopping",
		() => {
			let server: InspectedServer;
			let groups: CacheGroups;

			beforeAll(async () => {
				server = await InspectedServer.connect();
				groups = new CacheGroups(server.client);
			});

			afterAll(() => server.disconnect());

			it("destroys its group once two observations a threshold apart show it idle, and never that of a live instance blocked in a read", async () => {
				await using running = new AsyncDisposableStack();
				const topic = uniqueTopic();
				const probes = [new FakeProbe(), new FakeProbe()];
				const live = probes.map((probe) =>
					running.adopt(refreshingCache({ topic, probe }), (flume) =>
						flume.stop(),
					),
				);
				await Promise.all(live.map((flume) => flume.start()));
				const read = await groups.leaveRead(topic, GONE_INSTANCE);
				const neverRead = await groups.leaveUnread(topic, NEVER_READ_INSTANCE);
				const gone = systemClock.monotonicNow();

				await pollUntil(
					"the groups of the gone instances are destroyed",
					async () => {
						const names = await groups.names(topic);
						return !names.includes(read) && !names.includes(neverRead);
					},
					REMOVED_WITHIN_MS,
					systemClock,
				);

				expect({
					waitedAThreshold: systemClock.monotonicNow() - gone >= THRESHOLD_MS,
					groups: await groups.names(topic),
					liveGaps: probes.flatMap((probe) => probe.gapCalls),
				}).toEqual({
					waitedAThreshold: true,
					groups: live.map((flume) => groups.nameOf(flume.instanceId)).sort(),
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
				await groups.leaveUnread(topic, GONE_INSTANCE);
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

				expect(await groups.names(topic)).toEqual([]);
			});

			it("keeps the group of a live instance busy past its threshold across a reconnect, and delivers to it again once its slot frees", async () => {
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
					() => probes[0].leaseExtensionFailedCalls.length > 0,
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
				const gone = await groups.leaveRead(topic, GONE_INSTANCE);

				await pollUntil(
					"the group of the gone instance is destroyed",
					async () => !(await groups.names(topic)).includes(gone),
					REMOVED_WITHIN_MS,
					systemClock,
				);
				const kept = await groups.names(topic);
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
					kept: kept.includes(groups.nameOf(busy.instanceId)),
					gaps: probes.flatMap((probe) => probe.gapCalls),
				}).toEqual({ kept: true, gaps: [] });
			}, 90_000);
		},
	);
});
