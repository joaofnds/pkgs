import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { ParkedExpiry } from "@joaofnds/flume";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { parkingStreamKey } from "../../src/redis-keys";
import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { monitored } from "../monitored-commands";
import { billingSubscription } from "../support/billing-subscription";
import { chargeOf } from "../support/charge-of";
import { NO_GAPS } from "../support/no-gaps";
import { SweepHarness } from "../support/sweep-harness";
import { CUTOFF_MS } from "../support/sweep-runs";
import { uniqueTopic } from "../support/unique-topic";

/** A node and a half under the server's default of 100 messages a node, so an approximate trim at 121 leaves the second node whole. */
const NODE_AND_A_HALF_MS = Array.from({ length: 150 }, (_, index) => index + 1);

describe(RedisRetentionSweep, () => {
	let harness: SweepHarness;

	beforeAll(async () => {
		harness = await SweepHarness.setup();
	});

	afterAll(() => harness.teardown());

	describe("when a subscription's parking holds messages past its parking age", () => {
		it("removes each parked message stored before the parking's cutoff", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.park(chargeOf(topic));

			await harness.sweeps.run(topic, {
				parkings: [
					{ subscription: chargeOf(topic), cutoffServerMs: CUTOFF_MS },
				],
			});

			expect(await harness.topics.parkedIds(chargeOf(topic))).toEqual(
				ids.slice(3),
			);
		});

		it("adds what it removed to the subscription's expired parked messages and leaves no intent behind", async () => {
			const topic = uniqueTopic();
			await harness.topics.park(chargeOf(topic));

			await harness.sweeps.run(topic, {
				parkings: [
					{ subscription: chargeOf(topic), cutoffServerMs: CUTOFF_MS },
				],
			});

			expect({
				gaps: await harness.retention.gaps(topic),
				intents: await harness.intents.count(topic),
			}).toEqual({
				gaps: [
					{
						subscription: chargeOf(topic),
						totals: NO_GAPS,
						parked: { expired: 3, unknown: 0 },
					},
				],
				intents: 0,
			});
		});

		it("reports each count it adds to a subscription's expired parked messages once it lands", async () => {
			const topic = uniqueTopic();
			await harness.topics.park(chargeOf(topic));
			const expired: ParkedExpiry[] = [];

			await harness.sweeps.run(topic, {
				parkings: [
					{ subscription: chargeOf(topic), cutoffServerMs: CUTOFF_MS },
				],
				expired: (expiry) => expired.push(expiry),
			});

			expect(expired).toEqual([
				{ subscription: chargeOf(topic), count: 3, bound: "exact" },
			]);
		});

		it("sweeps each subscription's parking at its own cutoff", async () => {
			const topic = uniqueTopic();
			await harness.topics.park(chargeOf(topic));
			await harness.topics.park(billingSubscription(topic, "audit"));

			await harness.sweeps.run(topic, {
				parkings: [
					{ subscription: chargeOf(topic), cutoffServerMs: 2_000 },
					{
						subscription: billingSubscription(topic, "audit"),
						cutoffServerMs: 5_000,
					},
				],
			});

			expect({
				charge: await harness.sweeps.expiredOf(chargeOf(topic)),
				audit: await harness.sweeps.expiredOf(
					billingSubscription(topic, "audit"),
				),
			}).toEqual({
				charge: { expired: 1, unknown: 0 },
				audit: { expired: 4, unknown: 0 },
			});
		});

		it("adds each sweep's expired parked messages to the totals", async () => {
			const topic = uniqueTopic();
			await harness.topics.park(chargeOf(topic));
			await harness.sweeps.run(topic, {
				parkings: [{ subscription: chargeOf(topic), cutoffServerMs: 2_000 }],
			});
			await harness.topics.periodPassed(topic);

			await harness.sweeps.run(topic, {
				parkings: [
					{ subscription: chargeOf(topic), cutoffServerMs: CUTOFF_MS },
				],
			});

			expect(await harness.sweeps.expiredOf(chargeOf(topic))).toEqual({
				expired: 3,
				unknown: 0,
			});
		});

		it("trims the parking in bounded chunks until one removes nothing, then exactly", async () => {
			const topic = uniqueTopic();
			await harness.topics.park(chargeOf(topic), NODE_AND_A_HALF_MS);
			const commands = await monitored(harness.server.client, () =>
				harness.sweeps.run(topic, {
					parkings: [{ subscription: chargeOf(topic), cutoffServerMs: 121 }],
				}),
			);

			const parking = parkingStreamKey(chargeOf(topic));
			const trims = commands
				.map(({ args }) => args)
				.filter(([name, stream]) => name === "XTRIM" && stream === parking);

			expect({
				trims,
				remaining: (await harness.server.streams.ids(parking)).length,
				expired: await harness.sweeps.expiredOf(chargeOf(topic)),
			}).toEqual({
				trims: [
					["XTRIM", parking, "MINID", "~", "121-0", "LIMIT", "10000"],
					["XTRIM", parking, "MINID", "~", "121-0", "LIMIT", "10000"],
					["XTRIM", parking, "MINID", "121-0"],
				],
				remaining: 30,
				expired: { expired: 120, unknown: 0 },
			});
		});

		it("sweeps a subscription with no parking without creating one", async () => {
			const topic = uniqueTopic();

			await harness.sweeps.run(topic, {
				parkings: [
					{ subscription: chargeOf(topic), cutoffServerMs: CUTOFF_MS },
				],
			});

			expect({
				parking: await harness.server.client.exists(
					parkingStreamKey(chargeOf(topic)),
				),
				gaps: await harness.retention.gaps(topic),
			}).toEqual({ parking: 0, gaps: [] });
		});

		it("counts nothing against a parking whose key another type took", async () => {
			const topic = uniqueTopic();
			await harness.server.client.set(
				parkingStreamKey(chargeOf(topic)),
				"not a stream",
			);

			const cause = await rejectionOf(
				harness.sweeps.run(topic, {
					parkings: [
						{ subscription: chargeOf(topic), cutoffServerMs: CUTOFF_MS },
					],
				}),
			);

			expect({
				cause,
				intents: await harness.intents.count(topic),
			}).toEqual({
				cause: expect.objectContaining({
					message: expect.stringMatching(/^WRONGTYPE /),
				}),
				intents: 0,
			});
		});

		it("removes nothing from the parking when its period has passed before it starts", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.park(chargeOf(topic));
			const ended = new AbortController();
			ended.abort();

			await harness.sweeps.run(topic, {
				signal: ended.signal,
				parkings: [
					{ subscription: chargeOf(topic), cutoffServerMs: CUTOFF_MS },
				],
			});

			expect(await harness.topics.parkedIds(chargeOf(topic))).toEqual(ids);
		});
	});
});
