import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { ParkedExpiry } from "@joaofnds/flume";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { WatchError } from "redis";
import { sweepIntentKey, topicStreamKey } from "../../src/redis-keys";
import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { billingSubscription } from "../support/billing-subscription";
import { chargeOf } from "../support/charge-of";
import { deletingBefore } from "../support/deleting-before";
import { exact } from "../support/exact";
import { NO_GAPS } from "../support/no-gaps";
import { onCall } from "../support/on-call";
import { settlingAround } from "../support/settling-around";
import { SweepHarness } from "../support/sweep-harness";
import { CUTOFF_MS, PERIOD_MS } from "../support/sweep-runs";
import { uniqueTopic } from "../support/unique-topic";

const SHORT_PERIOD_MS = 5;
/** The first chunk of a sweep over the five stored or parked messages trims nothing, since their one node holds messages inside the age. */
const SECOND_CHUNK = 2;
/** A node and a half under the server's default of 100 messages a node, so an approximate trim at 121 leaves the second node whole. */
const NODE_AND_A_HALF_MS = Array.from({ length: 150 }, (_, index) => index + 1);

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
				charge: await harness.sweeps.totalsOf(chargeOf(topic)),
				audit: await harness.sweeps.totalsOf(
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

			expect(await harness.sweeps.totalsOf(chargeOf(topic))).toEqual({
				...NO_GAPS,
				neverDelivered: exact(40),
				unknown: 1,
			});
		});

		it("settles that sweep's intent with no gap when a retire deletes the topic stream as it settles", async () => {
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

			const ended = await harness.sweeps
				.run(topic, {
					by: retired,
					periodMs: SHORT_PERIOD_MS,
				})
				.then(
					() => "ended",
					(failure) => failure,
				);

			expect({
				ended,
				charge: await harness.sweeps.totalsOf(chargeOf(topic)),
				intents: await harness.intents.count(topic),
			}).toEqual({ ended: "ended", charge: undefined, intents: 0 });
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
				charge: await harness.sweeps.totalsOf(chargeOf(topic)),
				intents: await harness.intents.count(topic),
			}).toEqual({ charge: { ...NO_GAPS, unknown: 250 }, intents: 0 });
		});

		it("leaves its intents to a later sweep once its own period has passed", async () => {
			const topic = uniqueTopic();
			await harness.intents.writeAgo(topic, 3 * PERIOD_MS);

			await harness.sweeps.run(topic, { signal: AbortSignal.abort() });

			expect(await harness.intents.count(topic)).toBe(1);
		});

		it("leaves the intent of a sweep that may still run", async () => {
			const topic = uniqueTopic();
			await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic));
			await harness.intents.writeAgo(topic, 1.5 * PERIOD_MS);

			await harness.sweeps.run(topic);

			expect({
				charge: await harness.sweeps.totalsOf(chargeOf(topic)),
				intents: await harness.intents.count(topic),
			}).toEqual({
				charge: { ...NO_GAPS, neverDelivered: exact(3) },
				intents: 1,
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
						{ command, when },
					),
				});

				const counted = await harness.sweeps.reported(topic, { by: settled });

				expect({
					totals: await harness.sweeps.totalsOf(chargeOf(topic)),
					counted,
				}).toEqual({ totals: undefined, counted: [] });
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
						{ command, when },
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

				expect({
					parked: await harness.sweeps.expiredOf(chargeOf(topic)),
					expired,
				}).toEqual({ parked: undefined, expired: [] });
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
					onCall(SECOND_CHUNK, () => harness.intents.write(topic)),
					{ command: "xRange", when: "after" },
				),
			});

			await harness.sweeps.run(topic, { by: contended });

			expect(await harness.sweeps.totalsOf(chargeOf(topic))).toEqual({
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
					onCall(SECOND_CHUNK, () => harness.intents.write(topic)),
					{ command: "xRange", when: "after" },
				),
			});

			await harness.sweeps.run(topic, {
				by: contended,
				parkings: [
					{ subscription: chargeOf(topic), cutoffServerMs: CUTOFF_MS },
				],
			});

			expect(await harness.sweeps.expiredOf(chargeOf(topic))).toEqual({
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
					{ command: "xRange", when: "after" },
				),
			});

			const failure = await harness.sweeps.run(topic, { by: contended }).then(
				() => undefined,
				(error: unknown) => error,
			);

			expect({ failure, attempts }).toEqual({
				failure: expect.any(WatchError),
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
				charge: await harness.sweeps.expiredOf(chargeOf(topic)),
				audit: await harness.sweeps.expiredOf(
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
