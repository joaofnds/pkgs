import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { gapsKey, groupName, topicStreamKey } from "../../src/redis-keys";
import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { billingSubscription } from "../support/billing-subscription";
import { chargeOf } from "../support/charge-of";
import { exact } from "../support/exact";
import { NO_GAPS } from "../support/no-gaps";
import { SweepHarness } from "../support/sweep-harness";
import { CUTOFF_MS, SHORT_PERIOD_MS } from "../support/sweep-runs";
import { NODE_AND_A_HALF_MS } from "../support/swept-topics";
import { uniqueTopic } from "../support/unique-topic";

const PAST_THE_FIRST_NODE_MS = 141;

describe(RedisRetentionSweep, () => {
	let harness: SweepHarness;

	beforeAll(async () => {
		harness = await SweepHarness.setup();
	});

	afterAll(() => harness.teardown());

	it("removes what the topic stored before the cutoff", async () => {
		const topic = uniqueTopic();
		const ids = await harness.topics.store(topic);

		await harness.sweeps.run(topic);

		expect(await harness.topics.ids(topic)).toEqual(ids.slice(3));
	});

	it("removes what the topic stored inside the cutoff's millisecond", async () => {
		const topic = uniqueTopic();
		const ids = await harness.topics.store(topic);

		await harness.sweeps.run(topic, { cutoffServerMs: CUTOFF_MS + 0.5 });

		expect(await harness.topics.ids(topic)).toEqual(ids.slice(4));
	});

	it("counts what a subscription had yet to receive as never delivered", async () => {
		const topic = uniqueTopic();
		await harness.topics.store(topic);
		await harness.topics.subscribe(chargeOf(topic));

		await harness.sweeps.run(topic);

		expect(await harness.sweeps.maybeTotalsOf(chargeOf(topic))).toEqual({
			...NO_GAPS,
			neverDelivered: exact(3),
		});
	});

	it("counts what a subscription held as removed while pending", async () => {
		const topic = uniqueTopic();
		await harness.topics.store(topic);
		await harness.topics.subscribe(chargeOf(topic), {
			read: 3,
			acknowledged: 1,
		});

		await harness.sweeps.run(topic);

		expect(await harness.sweeps.maybeTotalsOf(chargeOf(topic))).toEqual({
			...NO_GAPS,
			removedWhilePending: exact(2),
		});
	});

	it("counts nothing for a subscription that acknowledged what was removed", async () => {
		const topic = uniqueTopic();
		await harness.topics.store(topic);
		await harness.topics.subscribe(chargeOf(topic), {
			read: 5,
			acknowledged: 5,
		});

		await harness.sweeps.run(topic);

		expect(await harness.sweeps.maybeTotalsOf(chargeOf(topic))).toBeUndefined();
	});

	it("adds what each broadcast instance had yet to receive to its subscription's totals, with no field of the instance's own", async () => {
		const topic = uniqueTopic();
		await harness.topics.store(topic);
		await harness.topics.subscribeInstance(topic, "00000000000000aa");
		await harness.topics.subscribeInstance(topic, "00000000000000bb");

		await harness.sweeps.run(topic);

		expect(await harness.server.client.hGetAll(gapsKey(topic))).toEqual({
			"billing:charge:never": "6",
			"counted-deletion": "0-0",
		});
	});

	it("ignores a cause it does not know, as a newer version may write one", async () => {
		const topic = uniqueTopic();
		await harness.server.client.hSet(gapsKey(topic), {
			"billing:charge:never": 1,
			"billing:charge:later": 5,
		});

		expect(await harness.sweeps.maybeTotalsOf(chargeOf(topic))).toEqual({
			...NO_GAPS,
			neverDelivered: exact(1),
		});
	});

	it("adds each sweep's counts to the totals", async () => {
		const topic = uniqueTopic();
		await harness.topics.store(topic);
		await harness.topics.subscribe(chargeOf(topic));
		await harness.sweeps.run(topic);
		await harness.topics.periodPassed(topic);

		await harness.sweeps.run(topic, { cutoffServerMs: CUTOFF_MS + 1 });

		expect(await harness.sweeps.maybeTotalsOf(chargeOf(topic))).toEqual({
			...NO_GAPS,
			neverDelivered: exact(4),
		});
	});

	it("reports each count it adds to a subscription's totals as the chunk that counted it lands", async () => {
		const topic = uniqueTopic();
		await harness.topics.store(topic);
		await harness.topics.subscribe(chargeOf(topic), {
			read: 1,
			acknowledged: 0,
		});

		const counted = await harness.sweeps.reported(topic);

		expect(counted).toEqual([
			{
				subscription: chargeOf(topic),
				cause: "removed-while-pending",
				...exact(1),
			},
			{ subscription: chargeOf(topic), cause: "never-delivered", ...exact(2) },
		]);
	});

	it("leaves no intent behind once its counts are written", async () => {
		const topic = uniqueTopic();
		await harness.topics.store(topic);
		await harness.topics.subscribe(chargeOf(topic));

		await harness.sweeps.run(topic);

		expect(await harness.intents.count(topic)).toBe(0);
	});

	it("sweeps a topic with no stream without failing", async () => {
		const topic = uniqueTopic();

		await harness.sweeps.run(topic);

		expect(await harness.retention.gaps(topic)).toEqual([]);
	});

	it("keeps what the subscriptions of a window topic acknowledged inside its age", async () => {
		const topic = uniqueTopic();
		const ids = await harness.topics.store(topic);
		await harness.topics.subscribe(chargeOf(topic), {
			read: 5,
			acknowledged: 5,
		});

		await harness.sweeps.run(topic, { cutoffServerMs: 0 });

		expect(await harness.topics.ids(topic)).toEqual(ids);
	});

	describe("when an entry the subscription has yet to read was deleted outside flume", () => {
		it("counts a gap of unknown size for the subscription along with what the sweep removed", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic));
			await harness.server.client.xDel(topicStreamKey(topic), ids[3]);

			await harness.sweeps.run(topic);

			expect(await harness.sweeps.maybeTotalsOf(chargeOf(topic))).toEqual({
				...NO_GAPS,
				neverDelivered: exact(3),
				unknown: 1,
			});
		});

		it("counts no gap of unknown size for a subscription that read past the deleted entry", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic), {
				read: 5,
				acknowledged: 5,
			});
			await harness.server.client.xDel(topicStreamKey(topic), ids[3]);

			await harness.sweeps.run(topic);

			expect(
				await harness.sweeps.maybeTotalsOf(chargeOf(topic)),
			).toBeUndefined();
		});

		it("counts that gap once over the chunks of a sweep", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic, NODE_AND_A_HALF_MS);
			await harness.topics.subscribe(chargeOf(topic));
			await harness.server.client.xDel(topicStreamKey(topic), ids[50]);

			await harness.sweeps.run(topic, {
				cutoffServerMs: PAST_THE_FIRST_NODE_MS,
			});

			const totals = await harness.sweeps.maybeTotalsOf(chargeOf(topic));
			expect(totals?.unknown).toBe(1);
		});

		it("counts that gap at the first sweep that sees it, before any sweep removes the deleted entry's place", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic, NODE_AND_A_HALF_MS);
			await harness.topics.subscribe(chargeOf(topic));
			await harness.server.client.xDel(topicStreamKey(topic), ids[145]);

			await harness.sweeps.run(topic, {
				cutoffServerMs: PAST_THE_FIRST_NODE_MS,
			});

			const totals = await harness.sweeps.maybeTotalsOf(chargeOf(topic));
			expect(totals?.unknown).toBe(1);
		});

		it("counts the gap of two deletions a sweep passes only the first of, though the subscription then reads past both", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic, NODE_AND_A_HALF_MS);
			await harness.topics.subscribe(chargeOf(topic));
			await harness.server.client.xDel(topicStreamKey(topic), ids[20]);
			await harness.server.client.xDel(topicStreamKey(topic), ids[145]);
			await harness.sweeps.run(topic, {
				cutoffServerMs: PAST_THE_FIRST_NODE_MS,
			});
			await harness.topics.read(chargeOf(topic), {
				read: 150,
				acknowledged: 150,
			});
			await harness.topics.periodPassed(topic);

			await harness.sweeps.run(topic, { periodMs: SHORT_PERIOD_MS });

			const totals = await harness.sweeps.maybeTotalsOf(chargeOf(topic));
			expect(totals?.unknown).toBe(1);
		});

		it("counts no gap of unknown size for a subscription whose position reads no lag though nothing was deleted", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic);
			await harness.server.client.xGroupCreate(
				topicStreamKey(topic),
				groupName(billingSubscription(topic, "charge")),
				ids[1],
			);

			await harness.sweeps.run(topic);

			const totals = await harness.sweeps.maybeTotalsOf(chargeOf(topic));
			expect(totals?.unknown).toBe(0);
		});

		it("counts that gap once over sweeps", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic));
			await harness.server.client.xDel(topicStreamKey(topic), ids[1]);
			await harness.sweeps.run(topic, { cutoffServerMs: 3_000 });
			await harness.topics.periodPassed(topic);

			await harness.sweeps.run(topic, { periodMs: SHORT_PERIOD_MS });

			const totals = await harness.sweeps.maybeTotalsOf(chargeOf(topic));
			expect(totals?.unknown).toBe(1);
		});
	});

	describe("when a subscription loses messages or its parking outside flume", () => {
		it("adds a gap of unknown size to the subscription's totals for each loss of its messages", async () => {
			const topic = uniqueTopic();

			await harness.retention.recordLoss(chargeOf(topic), "messages");
			await harness.retention.recordLoss(chargeOf(topic), "messages");

			expect(await harness.sweeps.maybeTotalsOf(chargeOf(topic))).toEqual({
				...NO_GAPS,
				unknown: 2,
			});
		});

		it("adds an unknown count to the subscription's expired parked messages for each loss of its parking", async () => {
			const topic = uniqueTopic();

			await harness.retention.recordLoss(chargeOf(topic), "parking");

			expect(await harness.sweeps.maybeExpiredOf(chargeOf(topic))).toEqual({
				expired: 0,
				unknown: 1,
			});
		});
	});

	describe("when one stands inside what was removed", () => {
		it("counts each subscription by its own position", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic), {
				read: 2,
				acknowledged: 2,
			});
			await harness.topics.subscribe(billingSubscription(topic, "audit"));

			await harness.sweeps.run(topic);

			const ids = await harness.topics.ids(topic);
			expect({
				charge: await harness.sweeps.maybeTotalsOf(chargeOf(topic)),
				audit: await harness.sweeps.maybeTotalsOf(
					billingSubscription(topic, "audit"),
				),
				remaining: ids.length,
			}).toEqual({
				charge: { ...NO_GAPS, neverDelivered: exact(1) },
				audit: { ...NO_GAPS, neverDelivered: exact(3) },
				remaining: 2,
			});
		});
	});

	describe("when it removes them over several chunks", () => {
		it("counts each held message once", async () => {
			const topic = uniqueTopic();
			const held = Array.from({ length: 250 }, (_, index) => index + 1);
			await harness.topics.store(topic, held);
			await harness.topics.subscribe(chargeOf(topic), {
				read: held.length,
				acknowledged: 0,
			});

			await harness.sweeps.run(topic, { cutoffServerMs: held.length + 1 });

			expect(await harness.sweeps.maybeTotalsOf(chargeOf(topic))).toEqual({
				...NO_GAPS,
				removedWhilePending: exact(held.length),
			});
		});
	});
});
