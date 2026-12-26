import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { Retention, SystemClock } from "@joaofnds/flume";
import { HeldHandler, pollUntil } from "@joaofnds/flume-test-support";
import { broadcastThresholdMs } from "@joaofnds/flume/adapter";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";
import { FakeProbe } from "@joaofnds/flume/testing";

import { NatsBroker } from "../src/nats-broker";
import { BroadcastConsumers } from "./support/broadcast-consumers";
import { INACTIVITY_CHECKED_WITHIN_MS } from "./support/inactivity-check";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { OpenedFlumes } from "./support/opened-flumes";
import { refreshCacheConsumerOf } from "./support/refresh-cache-consumer-of";
import { refreshingCache } from "./support/refreshing-cache";
import { uniqueTopic } from "./support/unique-topic";

const SWEPT = Retention.window({ maxAgeMs: 60_000 });
const THRESHOLD_MS = broadcastThresholdMs(MIN_LEASE_MS);
const ACK_WAIT_MS = MIN_LEASE_MS;
const REMOVED_WITHIN_MS =
	ACK_WAIT_MS + THRESHOLD_MS + INACTIVITY_CHECKED_WITHIN_MS;
const GONE_INSTANCE = "00000000deadbeef";
const IDLE_INSTANCE = "00000000ceadbeef";

const systemClock = new SystemClock();

describe(NatsBroker, () => {
	describe.concurrent(
		"when a broadcast instance is gone without stopping",
		() => {
			let inspector: JetStreamInspector;

			beforeAll(async () => {
				inspector = await JetStreamInspector.connect();
			});

			afterAll(() => inspector.close());

			it("leaves the server to remove a gone instance's consumer a threshold after its last ack wait, and keeps those of live instances", async () => {
				await using flumes = new OpenedFlumes();
				const topic = uniqueTopic();
				const consumers = new BroadcastConsumers(inspector, topic);
				const probes = [new FakeProbe(), new FakeProbe()];
				const live = probes.map((probe) =>
					refreshingCache(flumes, { topic, retention: SWEPT, probe }),
				);
				await Promise.all(live.map((flume) => flume.start()));
				const holding = await consumers.leaveBehind(GONE_INSTANCE);
				const holdingNothing = await consumers.leaveBehind(IDLE_INSTANCE);
				await live[0].emit(topic.name, "refresh");
				const held = await consumers.take(holding);
				const gone = systemClock.monotonicNow();

				await pollUntil(
					"the consumers of the gone instances are deleted",
					async () => {
						const names = await consumers.names();
						return !names.includes(holding) && !names.includes(holdingNothing);
					},
					REMOVED_WITHIN_MS,
					systemClock,
				);

				expect({
					held,
					waitedAThreshold: systemClock.monotonicNow() - gone >= THRESHOLD_MS,
					consumers: await consumers.names(),
					liveGaps: probes.flatMap((probe) => probe.gapCalls),
				}).toEqual({
					held: true,
					waitedAThreshold: true,
					consumers: live.map(refreshCacheConsumerOf).sort(),
					liveGaps: [],
				});
			}, 90_000);

			it("deletes the consumer of every instance of a retired broadcast subscription, a gone instance's included", async () => {
				await using flumes = new OpenedFlumes();
				const topic = uniqueTopic();
				const consumers = new BroadcastConsumers(inspector, topic);
				const live = refreshingCache(flumes, { topic, retention: SWEPT });
				await live.start();
				await consumers.leaveBehind(GONE_INSTANCE);
				const retiring = flumes.open();

				await retiring.retire([
					{ topic: topic.name, subscription: "refresh-cache" },
				]);

				expect(await consumers.names()).toEqual([]);
			});

			it("keeps a live instance's consumer while its one slot stays busy past the threshold, and delivers again once the slot frees", async () => {
				await using flumes = new OpenedFlumes();
				const topic = uniqueTopic();
				const consumers = new BroadcastConsumers(inspector, topic);
				using handler = new HeldHandler();
				const probe = new FakeProbe();
				const busy = refreshingCache(flumes, {
					topic,
					retention: Retention.DEFAULT,
					handler,
					probe,
					slots: 1,
				});
				await busy.start();
				const info = await consumers.infoOf(busy);
				const gone = await consumers.leaveBehind(GONE_INSTANCE);
				await busy.emit(topic.name, "refresh");
				await pollUntil(
					"the slot is held",
					() => handler.running === 1,
					5_000,
					systemClock,
				);
				await consumers.take(gone);

				await pollUntil(
					"the consumer of the gone instance is deleted",
					async () => {
						const names = await consumers.names();
						return !names.includes(gone);
					},
					REMOVED_WITHIN_MS,
					systemClock,
				);
				const kept = await consumers.infoOf(busy);
				handler.release();
				await busy.emit(topic.name, "refresh again");

				await pollUntil(
					"the next message is delivered",
					() => handler.running === 2,
					10_000,
					systemClock,
				);

				expect({ created: kept.created, gaps: probe.gapCalls }).toEqual({
					created: info.created,
					gaps: [],
				});
			}, 90_000);
		},
	);
});
