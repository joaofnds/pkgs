import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { rejectionOf } from "@joaofnds/flume-test-support";
import { ParkedExpiry, SweepRefusedError } from "@joaofnds/flume/adapter";

import { sweepIntentKey, topicStreamKey } from "../../src/redis-keys";
import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { TransactionContendedError } from "../../src/transaction-contended-error";
import { billingSubscription } from "../support/billing-subscription";
import { chargeOf } from "../support/charge-of";
import { deletingBefore } from "../support/deleting-before";
import { exact } from "../support/exact";
import { NO_GAPS } from "../support/no-gaps";
import { onCall } from "../support/on-call";
import { settlingAround } from "../support/settling-around";
import { SweepHarness } from "../support/sweep-harness";
import { CUTOFF_MS, PERIOD_MS, SHORT_PERIOD_MS } from "../support/sweep-runs";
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

	describe("when an earlier sweep died between its trim and its count", () => {
		it("settles that sweep's intent as a gap of unknown size for each subscription with a position once twice the period has passed", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic, NODE_AND_A_HALF_MS);
			await harness.topics.subscribe(chargeOf(topic));
			await harness.topics.subscribe(billingSubscription(topic, "audit"), {
				read: 150,
				acknowledged: 150,
			});
			await harness.server.client.xGroupCreate(
				topicStreamKey(topic),
				"inspector",
				"0",
			);
			await rejectionOf(
				harness.sweeps.run(topic, {
					by: harness.dyingSweep(),
					cutoffServerMs: 121,
					periodMs: SHORT_PERIOD_MS,
				}),
			);
			const leftByTheDeadSweep = await harness.server.client.xLen(
				topicStreamKey(topic),
			);
			await harness.intents.untilDead(topic, SHORT_PERIOD_MS);

			await harness.sweeps.run(topic, {
				cutoffServerMs: 121,
				periodMs: SHORT_PERIOD_MS,
			});

			expect({
				leftByTheDeadSweep,
				charge: await harness.sweeps.maybeTotalsOf(chargeOf(topic)),
				audit: await harness.sweeps.maybeTotalsOf(
					billingSubscription(topic, "audit"),
				),
				intents: await harness.intents.count(topic),
			}).toEqual({
				leftByTheDeadSweep: 50,
				charge: { ...NO_GAPS, neverDelivered: exact(20), unknown: 1 },
				audit: { ...NO_GAPS, unknown: 1 },
				intents: 0,
			});
		});

		it("settles that sweep's intent as one gap of unknown size of a broadcast subscription, whatever number of instances it has", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic, NODE_AND_A_HALF_MS);
			await harness.topics.subscribeInstance(topic, "00000000000000aa");
			await harness.topics.subscribeInstance(topic, "00000000000000bb");
			await rejectionOf(
				harness.sweeps.run(topic, {
					by: harness.dyingSweep(),
					cutoffServerMs: 121,
					periodMs: SHORT_PERIOD_MS,
				}),
			);
			await harness.intents.untilDead(topic, SHORT_PERIOD_MS);

			await harness.sweeps.run(topic, {
				cutoffServerMs: 121,
				periodMs: SHORT_PERIOD_MS,
			});

			expect(await harness.sweeps.maybeTotalsOf(chargeOf(topic))).toEqual({
				...NO_GAPS,
				neverDelivered: exact(40),
				unknown: 1,
			});
		});

		it("reports the gap of unknown size it settles for each subscription", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic), {
				read: 5,
				acknowledged: 5,
			});
			await rejectionOf(
				harness.sweeps.run(topic, {
					by: harness.dyingSweep(),
					periodMs: SHORT_PERIOD_MS,
				}),
			);
			await harness.intents.untilDead(topic, SHORT_PERIOD_MS);

			const counted = await harness.sweeps.reported(topic, {
				periodMs: SHORT_PERIOD_MS,
			});

			expect(counted).toEqual([
				{
					subscription: chargeOf(topic),
					cause: "unknown",
					count: 1,
					bound: "unknown",
				},
			]);
		});

		it("settles every intent it left, however many", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic), {
				read: 5,
				acknowledged: 5,
			});
			await harness.intents.writeAgo(topic, 3 * PERIOD_MS, { times: 250 });

			await harness.sweeps.run(topic);

			expect({
				charge: await harness.sweeps.maybeTotalsOf(chargeOf(topic)),
				intents: await harness.intents.count(topic),
			}).toEqual({ charge: { ...NO_GAPS, unknown: 250 }, intents: 0 });
		});

		it("leaves that sweep's intents to a later one when its signal has aborted", async () => {
			const topic = uniqueTopic();
			await harness.intents.writeAgo(topic, 3 * PERIOD_MS);

			await harness.sweeps.run(topic, { signal: AbortSignal.abort() });

			expect(await harness.intents.count(topic)).toBe(1);
		});

		it("leaves the rest of that sweep's intents to a later one when its signal aborts between two", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic), {
				read: 5,
				acknowledged: 5,
			});
			await harness.intents.writeAgo(topic, 3 * PERIOD_MS, { times: 3 });
			const period = new AbortController();

			await harness.sweeps.run(topic, {
				signal: period.signal,
				counted: () => period.abort(),
			});

			expect(await harness.intents.count(topic)).toBe(2);
		});

		it("leaves the intent of a sweep that may still run", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic));
			await harness.intents.writeAgo(topic, 1.5 * PERIOD_MS);

			await harness.sweeps.run(topic);

			expect({
				charge: await harness.sweeps.maybeTotalsOf(chargeOf(topic)),
				intents: await harness.intents.count(topic),
			}).toEqual({
				charge: { ...NO_GAPS, neverDelivered: exact(3) },
				intents: 1,
			});
		});

		describe("when a retire deletes the topic stream as it settles", () => {
			it("settles that sweep's intent with no gap", async () => {
				const topic = uniqueTopic();
				await harness.topics.store(topic);
				await harness.topics.subscribe(chargeOf(topic));
				await rejectionOf(
					harness.sweeps.run(topic, {
						by: harness.dyingSweep(),
						periodMs: SHORT_PERIOD_MS,
					}),
				);
				await harness.intents.untilDead(topic, SHORT_PERIOD_MS);
				const retired = harness.sweepOver({
					transaction: deletingBefore(
						harness.transaction,
						"xInfoGroups",
						topicStreamKey(topic),
					),
				});

				await harness.sweeps.run(topic, {
					by: retired,
					periodMs: SHORT_PERIOD_MS,
				});

				expect({
					charge: await harness.sweeps.maybeTotalsOf(chargeOf(topic)),
					intents: await harness.intents.count(topic),
				}).toEqual({ charge: undefined, intents: 0 });
			});
		});
	});

	describe("when another sweep settles each intent before this one commits it", () => {
		it.each([
			["before this one reads it", "watch", "before"],
			["after this one reads it", "xRange", "after"],
		] as const)(
			"records and reports nothing of what the other settled %s",
			async (_, command, when) => {
				const topic = uniqueTopic();
				await harness.topics.store(topic);
				await harness.topics.subscribe(chargeOf(topic));
				await harness.intents.writeAgo(topic, 3 * PERIOD_MS);
				const settled = harness.sweepOver({
					transaction: settlingAround(
						harness.transaction,
						() => harness.server.client.del(sweepIntentKey(topic)),
						{ command, key: sweepIntentKey(topic), when },
					),
				});

				const counted = await harness.sweeps.reported(topic, { by: settled });

				const ids = await harness.topics.ids(topic);
				expect({
					remaining: ids.length,
					totals: await harness.sweeps.maybeTotalsOf(chargeOf(topic)),
					counted,
				}).toEqual({ remaining: 2, totals: undefined, counted: [] });
			},
		);

		it.each([
			["before this one reads it", "watch", "before"],
			["after this one reads it", "xRange", "after"],
		] as const)(
			"records and reports no expired parked messages of what the other settled %s",
			async (_, command, when) => {
				const topic = uniqueTopic();
				await harness.topics.park(chargeOf(topic));
				const settled = harness.sweepOver({
					transaction: settlingAround(
						harness.transaction,
						() => harness.server.client.del(sweepIntentKey(topic)),
						{ command, key: sweepIntentKey(topic), when },
					),
				});
				const expired: ParkedExpiry[] = [];

				await harness.sweeps.run(topic, {
					by: settled,
					parkings: [
						{ subscription: chargeOf(topic), cutoffServerMs: CUTOFF_MS },
					],
					expired: (expiry) => expired.push(expiry),
				});

				const ids = await harness.topics.parkedIds(chargeOf(topic));
				expect({
					remaining: ids.length,
					totals: await harness.sweeps.maybeExpiredOf(chargeOf(topic)),
					expired,
				}).toEqual({ remaining: 2, totals: undefined, expired: [] });
			},
		);
	});

	describe("when another sweep writes an intent of its own as this one commits its counts", () => {
		it("records its counts all the same", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic));
			const contended = harness.sweepOver({
				transaction: settlingAround(
					harness.transaction,
					onCall(FIRST_CHUNK_THAT_TRIMS, () => harness.intents.write(topic)),
					{
						command: "xRange",
						key: sweepIntentKey(topic),
						when: "after",
					},
				),
			});

			await harness.sweeps.run(topic, { by: contended });

			expect(await harness.sweeps.maybeTotalsOf(chargeOf(topic))).toEqual({
				...NO_GAPS,
				neverDelivered: exact(3),
			});
		});

		it("records its expired parked messages all the same", async () => {
			const topic = uniqueTopic();
			await harness.topics.park(chargeOf(topic));
			const contended = harness.sweepOver({
				transaction: settlingAround(
					harness.transaction,
					onCall(FIRST_CHUNK_THAT_TRIMS, () => harness.intents.write(topic)),
					{
						command: "xRange",
						key: sweepIntentKey(topic),
						when: "after",
					},
				),
			});

			await harness.sweeps.run(topic, {
				by: contended,
				parkings: [
					{ subscription: chargeOf(topic), cutoffServerMs: CUTOFF_MS },
				],
			});

			expect(await harness.sweeps.maybeExpiredOf(chargeOf(topic))).toEqual({
				expired: 3,
				unknown: 0,
			});
		});

		it("gives up a sweep whose count write other intents abort more than 10 times", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			let attempts = 0;
			const contended = harness.sweepOver({
				transaction: settlingAround(
					harness.transaction,
					async () => {
						attempts += 1;
						await harness.intents.write(topic);
					},
					{
						command: "xRange",
						key: sweepIntentKey(topic),
						when: "after",
					},
				),
			});

			const failure = await rejectionOf(
				harness.sweeps.run(topic, { by: contended }),
			);

			expect({ failure, attempts }).toEqual({
				failure: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "unavailable",
					cause: expect.any(TransactionContendedError),
				}),
				attempts: 11,
			});
		});
	});

	describe("when an earlier sweep died between a parking trim and its count", () => {
		it("settles that intent as an unknown number of expired parked messages for the subscription it names alone", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic), {
				read: 5,
				acknowledged: 5,
			});
			await harness.topics.subscribe(billingSubscription(topic, "audit"), {
				read: 5,
				acknowledged: 5,
			});
			await harness.intents.writeParkingAgo(
				chargeOf(topic),
				3 * SHORT_PERIOD_MS,
			);
			const expired: ParkedExpiry[] = [];

			const counted = await harness.sweeps.reported(topic, {
				periodMs: SHORT_PERIOD_MS,
				expired: (expiry) => expired.push(expiry),
			});

			expect({
				charge: await harness.sweeps.maybeExpiredOf(chargeOf(topic)),
				audit: await harness.sweeps.maybeExpiredOf(
					billingSubscription(topic, "audit"),
				),
				counted,
				expired,
				intents: await harness.intents.count(topic),
			}).toEqual({
				charge: { expired: 0, unknown: 1 },
				audit: undefined,
				counted: [],
				expired: [
					{ subscription: chargeOf(topic), count: 1, bound: "unknown" },
				],
				intents: 0,
			});
		});
	});
});
