import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { atMost } from "@joaofnds/flume-test-support";
import { SweepRefusedError } from "@joaofnds/flume/adapter";
import { MultiErrorReply } from "redis";

import { retainedStartsKey, topicStreamKey } from "../../src/redis-keys";
import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { TransactionContendedError } from "../../src/transaction-contended-error";
import { monitored } from "../monitored-commands";
import { billingSubscription } from "../support/billing-subscription";
import { chargeOf } from "../support/charge-of";
import { declaration } from "../support/declaration";
import { deletingBefore } from "../support/deleting-before";
import { exact } from "../support/exact";
import { isEntryRead } from "../support/is-entry-read";
import { NO_GAPS } from "../support/no-gaps";
import { SweepHarness } from "../support/sweep-harness";
import {
	FIRST_CHUNK_THAT_TRIMS,
	NODE_AND_A_HALF_MS,
} from "../support/swept-topics";
import { uniqueTopic } from "../support/unique-topic";

describe(RedisRetentionSweep, () => {
	let harness: SweepHarness;

	beforeAll(async () => {
		harness = await SweepHarness.setup();
	});

	afterAll(() => harness.teardown());

	it("counts nothing for a subscription that reads past a chunk while the chunk runs", async () => {
		const topic = uniqueTopic();
		await harness.topics.store(topic);
		await harness.topics.subscribe(chargeOf(topic));

		await harness.chunks.whileHeld(
			FIRST_CHUNK_THAT_TRIMS,
			() => harness.topics.read(chargeOf(topic), { read: 4, acknowledged: 3 }),
			() => harness.sweeps.run(topic, { by: harness.heldSweep }),
		);

		const ids = await harness.topics.ids(topic);
		expect({
			remaining: ids.length,
			totals: await harness.sweeps.maybeTotalsOf(chargeOf(topic)),
		}).toEqual({ remaining: 2, totals: undefined });
	});

	it("counts nothing for a subscription that reads past what a chunk leaves while the chunk runs", async () => {
		const topic = uniqueTopic();
		await harness.topics.store(topic, NODE_AND_A_HALF_MS);
		await harness.topics.subscribe(chargeOf(topic));

		await harness.chunks.whileHeld(
			1,
			() =>
				harness.topics.read(chargeOf(topic), { read: 120, acknowledged: 120 }),
			() =>
				harness.sweeps.run(topic, {
					by: harness.heldSweep,
					cutoffServerMs: 121,
				}),
		);

		const ids = await harness.topics.ids(topic);
		expect({
			remaining: ids.length,
			totals: await harness.sweeps.maybeTotalsOf(chargeOf(topic)),
		}).toEqual({ remaining: 30, totals: undefined });
	});

	it("counts what a retained subscription declared while a chunk runs had yet to receive as never delivered", async () => {
		const topic = uniqueTopic();
		const [label] = declaration(topic).subscriptions;
		await harness.topics.store(topic);

		await harness.chunks.whileHeld(
			FIRST_CHUNK_THAT_TRIMS,
			() => harness.topology.createPosition(label, "retained"),
			() => harness.sweeps.run(topic, { by: harness.heldSweep }),
		);

		expect(await harness.sweeps.maybeTotalsOf(label)).toEqual({
			...NO_GAPS,
			neverDelivered: exact(3),
		});
	});

	it("trims in bounded chunks and reads no message of the topic", async () => {
		const topic = uniqueTopic();
		await harness.topics.store(topic);
		await harness.topics.subscribe(chargeOf(topic));

		const commands = await monitored(harness.server.client, () =>
			harness.sweeps.run(topic),
		);

		const key = topicStreamKey(topic);
		const onTopic = commands.filter(({ args }) => args.includes(key));

		expect({
			reads: onTopic.filter(isEntryRead),
			trims: onTopic
				.map(({ args }) => args)
				.filter(([name]) => name === "XTRIM"),
		}).toEqual({
			reads: [],
			trims: [
				["XTRIM", key, "MINID", "~", "4000-0", "LIMIT", "10000"],
				["XTRIM", key, "MINID", "4000-0"],
			],
		});
	});

	it.each(["window", "untilAcknowledged"] as const)(
		"reads no message of the topic or of its redrive routes while it trims them, under the %s strategy",
		async (strategy) => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic), {
				read: 2,
				acknowledged: 1,
			});
			const route = await harness.topics.redriveAcknowledged(topic, 1);

			const commands = await monitored(harness.server.client, () =>
				harness.sweeps.run(topic, { strategy }),
			);

			const onStreams = commands.filter(
				({ args }) =>
					args.includes(topicStreamKey(topic)) || args.includes(route),
			);

			expect({
				reads: onStreams.filter(isEntryRead),
				trimsRoute: onStreams.some(
					({ args }) => args[0] === "XTRIM" && args[1] === route,
				),
			}).toEqual({ reads: [], trimsRoute: true });
		},
	);

	it("totals an exact count and an upper bound as at most their sum", async () => {
		const topic = uniqueTopic();
		await harness.topics.store(topic);
		await harness.topics.subscribe(chargeOf(topic));
		await harness.sweeps.run(topic, { cutoffServerMs: 2_000 });
		await harness.topics.periodPassed(topic);

		await harness.chunks.whileHeld(
			FIRST_CHUNK_THAT_TRIMS,
			() => harness.topics.read(chargeOf(topic), { read: 2, acknowledged: 1 }),
			() => harness.sweeps.run(topic, { by: harness.heldSweep }),
		);

		expect(await harness.sweeps.maybeTotalsOf(chargeOf(topic))).toEqual({
			...NO_GAPS,
			neverDelivered: atMost(2),
			removedWhilePending: exact(1),
		});
	});

	it("reports a count it can only bound as at most that count", async () => {
		const topic = uniqueTopic();
		await harness.topics.store(topic);
		await harness.topics.subscribe(chargeOf(topic));

		const counted = await harness.chunks.whileHeld(
			FIRST_CHUNK_THAT_TRIMS,
			() => harness.topics.read(chargeOf(topic), { read: 2, acknowledged: 1 }),
			() => harness.sweeps.reported(topic, { by: harness.heldSweep }),
		);

		expect(counted).toEqual([
			{ subscription: chargeOf(topic), cause: "never-delivered", ...atMost(2) },
			{
				subscription: chargeOf(topic),
				cause: "removed-while-pending",
				...exact(1),
			},
		]);
	});

	describe("when a chunk's transaction does not commit", () => {
		it("gives up a sweep whose chunk a retained start aborts more than 10 times", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);

			const { outcome, held: attempts } = await harness.chunks.whileEveryHeld(
				() => harness.server.client.incr(retainedStartsKey(topic)),
				() => harness.sweeps.run(topic, { by: harness.heldSweep }),
			);

			expect({ outcome, attempts }).toEqual({
				outcome: {
					status: "rejected",
					reason: expect.objectContaining({
						constructor: SweepRefusedError,
						reason: "unavailable",
						cause: expect.any(TransactionContendedError),
					}),
				},
				attempts: 11,
			});
		});

		it("retries no chunk that fails for another reason", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);

			const { outcome, held: attempts } = await harness.chunks.whileEveryHeld(
				() =>
					harness.server.client
						.multi()
						.del(topicStreamKey(topic))
						.set(topicStreamKey(topic), "not a stream")
						.exec(),
				() => harness.sweeps.run(topic, { by: harness.heldSweep }),
			);

			expect({ outcome, attempts }).toEqual({
				outcome: { status: "rejected", reason: expect.any(MultiErrorReply) },
				attempts: 1,
			});
		});
	});

	describe("when a retire deletes the topic stream after a chunk finds it present", () => {
		it.each(["xInfoStream", "xInfoGroups"])(
			"ends the sweep without a failure though the stream goes before %s",
			async (command) => {
				const topic = uniqueTopic();
				await harness.topics.store(topic);
				await harness.topics.subscribe(chargeOf(topic));
				const retired = harness.sweepOver({
					transaction: deletingBefore(
						harness.transaction,
						command,
						topicStreamKey(topic),
					),
				});

				await harness.sweeps.run(topic, { by: retired });

				expect(
					await harness.sweeps.maybeTotalsOf(chargeOf(topic)),
				).toBeUndefined();
			},
		);
	});

	describe("when a retire deletes the topic stream while a chunk's transaction waits", () => {
		it("ends the sweep without a failure and counts nothing", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic));

			await harness.chunks.whileHeld(
				1,
				() => harness.server.client.del(topicStreamKey(topic)),
				() => harness.sweeps.run(topic, { by: harness.heldSweep }),
			);

			expect(
				await harness.sweeps.maybeTotalsOf(chargeOf(topic)),
			).toBeUndefined();
		});
	});

	describe("when its period passes while a chunk runs", () => {
		it("finishes that chunk and starts no other", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic, NODE_AND_A_HALF_MS);
			const ended = new AbortController();

			await harness.chunks.whileHeld(
				1,
				async () => ended.abort(),
				() =>
					harness.sweeps.run(topic, {
						by: harness.heldSweep,
						cutoffServerMs: 121,
						signal: ended.signal,
					}),
			);

			expect(await harness.topics.ids(topic)).toEqual(ids.slice(100));
		});
	});

	describe("when another instance destroys a group between a chunk's read of the groups and its transaction", () => {
		it("counts nothing for the destroyed group and keeps the count of the other", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic));
			await harness.topics.subscribe(billingSubscription(topic, "audit"));

			await harness.chunks.whileHeld(
				FIRST_CHUNK_THAT_TRIMS,
				() =>
					harness.server.client.xGroupDestroy(
						topicStreamKey(topic),
						"billing:audit",
					),
				() => harness.sweeps.run(topic, { by: harness.heldSweep }),
			);

			const ids = await harness.topics.ids(topic);
			expect({
				charge: await harness.sweeps.maybeTotalsOf(chargeOf(topic)),
				audit: await harness.sweeps.maybeTotalsOf(
					billingSubscription(topic, "audit"),
				),
				remaining: ids.length,
			}).toEqual({
				charge: { ...NO_GAPS, neverDelivered: exact(3) },
				audit: undefined,
				remaining: 2,
			});
		});
	});

	describe("when a subscription reads into a chunk while the chunk runs", () => {
		it("counts at most what it did not hold", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic));

			await harness.chunks.whileHeld(
				FIRST_CHUNK_THAT_TRIMS,
				() =>
					harness.topics.read(chargeOf(topic), { read: 2, acknowledged: 1 }),
				() => harness.sweeps.run(topic, { by: harness.heldSweep }),
			);

			expect(await harness.sweeps.maybeTotalsOf(chargeOf(topic))).toEqual({
				...NO_GAPS,
				neverDelivered: atMost(2),
				removedWhilePending: exact(1),
			});
		});
	});
});
