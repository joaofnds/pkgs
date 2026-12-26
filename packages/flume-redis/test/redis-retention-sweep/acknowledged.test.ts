import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { subscriptionIndexKey, topicStreamKey } from "../../src/redis-keys";
import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { afterGroupsRead } from "../support/after-groups-read";
import { chargeOf } from "../support/charge-of";
import { SweepHarness } from "../support/sweep-harness";
import { uniqueTopic } from "../support/unique-topic";

describe(RedisRetentionSweep, () => {
	let harness: SweepHarness;

	beforeAll(async () => {
		harness = await SweepHarness.setup();
	});

	afterAll(() => harness.teardown());

	describe("when its topic keeps messages until every subscription acknowledges them", () => {
		it("removes what every subscription acknowledged, inside its age", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic), {
				read: 5,
				acknowledged: 3,
			});

			await harness.sweeps.run(topic, {
				strategy: "untilAcknowledged",
				cutoffServerMs: 0,
			});

			expect(await harness.topics.ids(topic)).toEqual(ids.slice(3));
		});

		it("removes nothing once its period has passed", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic), {
				read: 5,
				acknowledged: 3,
			});

			await harness.sweeps.run(topic, {
				strategy: "untilAcknowledged",
				cutoffServerMs: 0,
				signal: AbortSignal.abort(),
			});

			expect(await harness.topics.ids(topic)).toEqual(ids);
		});

		it("sweeps a topic with no stream without failing", async () => {
			const topic = uniqueTopic();

			await harness.sweeps.run(topic, { strategy: "untilAcknowledged" });

			expect(await harness.retention.gaps(topic)).toEqual([]);
		});

		describe("when the topic has no subscription", () => {
			it("removes everything", async () => {
				const topic = uniqueTopic();
				await harness.topics.store(topic);

				await harness.sweeps.run(topic, {
					strategy: "untilAcknowledged",
					cutoffServerMs: 0,
				});

				expect(await harness.topics.ids(topic)).toEqual([]);
			});

			it("keeps what a subscription created while it reads has yet to read", async () => {
				const topic = uniqueTopic();
				await harness.topics.store(topic);
				let arrived: string[] = [];
				const control = afterGroupsRead(harness.control, async () => {
					await harness.server.groupOf(chargeOf(topic)).create("$");
					arrived = await harness.server.streams.append(
						topicStreamKey(topic),
						2,
					);
				});

				await harness.sweeps.run(topic, {
					strategy: "untilAcknowledged",
					cutoffServerMs: 0,
					by: harness.sweepOver({ control }),
				});

				expect(await harness.topics.ids(topic)).toEqual(arrived);
			});
		});
	});

	describe("when a subscription's redrive route holds messages", () => {
		it("removes what the route's group acknowledged", async () => {
			const topic = uniqueTopic();
			const route = await harness.topics.redriveAcknowledged(topic, 2);

			await harness.sweeps.run(topic, { cutoffServerMs: 0 });

			expect(await harness.server.streams.ids(route)).toEqual(["3000-0"]);
		});

		it("removes nothing from the route once its period has passed", async () => {
			const topic = uniqueTopic();
			const route = await harness.topics.redriveAcknowledged(topic, 2);

			await harness.sweeps.run(topic, {
				cutoffServerMs: 0,
				signal: AbortSignal.abort(),
			});

			expect(await harness.server.streams.ids(route)).toEqual([
				"1000-0",
				"2000-0",
				"3000-0",
			]);
		});

		it("keeps everything the route holds while its group is missing", async () => {
			const topic = uniqueTopic();
			const route = await harness.topics.redrive(topic);

			await harness.sweeps.run(topic, { cutoffServerMs: 0 });

			expect(await harness.server.streams.ids(route)).toEqual([
				"1000-0",
				"2000-0",
				"3000-0",
			]);
		});

		it("sweeps a subscription with no route without failing", async () => {
			const topic = uniqueTopic();
			await harness.server.client.sAdd(
				subscriptionIndexKey(topic),
				"billing:charge",
			);

			await harness.sweeps.run(topic, { cutoffServerMs: 0 });

			expect(await harness.retention.gaps(topic)).toEqual([]);
		});
	});
});
