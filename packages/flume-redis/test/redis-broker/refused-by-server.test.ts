import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import {
	Retention,
	SystemClock,
	SystemRandom,
	TopologyLostError,
} from "@joaofnds/flume";
import {
	disposeInTurn,
	pollUntil,
	shortestSweepDelayMs,
} from "@joaofnds/flume-test-support";
import { FakeClock, FakeProbe, FakeRandom } from "@joaofnds/flume/testing";

import { RedisBroker } from "../../src/redis-broker";
import { redriveStreamKey, topicStreamKey } from "../../src/redis-keys";
import { BillingInstances } from "../support/billing-instances";
import { chargeOf } from "../support/charge-of";
import { denialsLogged } from "../support/denials-logged";
import { endedByReply } from "../support/ended-by-reply";
import { errorReply } from "../support/error-reply";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { SubscriptionPair } from "../support/subscription-pair";
import { uniqueTopic } from "../support/unique-topic";

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	const instances = new BillingInstances();

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(() => disposeInTurn(instances, brokers));

	afterAll(() => server.disconnect());

	describe("when the server refuses one subscription for good", () => {
		const lost = expect.objectContaining({
			status: "terminal",
			reason: "lost",
			cause: expect.objectContaining({
				constructor: TopologyLostError,
				lost: ["messages"],
				cause: errorReply("NOGROUP"),
			}),
		});
		const healthy = { received: new Uint8Array([2]), status: "running" };

		it.each([
			{
				refused: "whose group was deleted, as lost",
				refuse: (pair: SubscriptionPair) =>
					server.groupOf(pair.troubledSub).destroy(),
				end: lost,
			},
			{
				refused: "whose redrive group was deleted, as lost",
				refuse: (pair: SubscriptionPair) =>
					server.redriveGroupOf(pair.troubledSub).destroy(),
				end: lost,
			},
			{
				refused: "whose redrive stream was deleted, as lost",
				refuse: (pair: SubscriptionPair) =>
					server.client.del(redriveStreamKey(pair.troubledSub)),
				end: lost,
			},
			{
				refused: "whose topic stream was deleted, as lost",
				refuse: (pair: SubscriptionPair) => server.client.del(pair.troubledKey),
				end: lost,
			},
			{
				refused: "whose stream key holds another type",
				refuse: (pair: SubscriptionPair) =>
					server.client
						.multi()
						.del(pair.troubledKey)
						.set(pair.troubledKey, "not a stream")
						.exec(),
				end: endedByReply("failed", "WRONGTYPE"),
			},
		])("ends only the subscription $refused", async ({ refuse, end }) => {
			const pair = await SubscriptionPair.start(brokers);

			await refuse(pair);

			expect(await pair.ends()).toEqual({ troubled: end, healthy });
		});

		it("ends only the subscription whose key permission was revoked", async () => {
			await using user = await server.unrestrictedUser();
			const pair = await SubscriptionPair.start(brokers, {
				url: user.url,
			});

			await server.client.aclSetUser(user.name, [
				"resetkeys",
				...pair.healthyKeys.map((key) => `~${key}`),
			]);

			expect(await pair.ends()).toEqual({
				troubled: endedByReply("permission", "NOPERM"),
				healthy,
			});
		});

		it("ends only the subscription that may no longer acknowledge", async () => {
			await using user = await server.unrestrictedUser();
			const pair = await SubscriptionPair.start(brokers, {
				url: user.url,
			});
			await server.client.aclSetUser(user.name, [
				"-xack",
				`(+xack ${pair.healthyKeys.map((key) => `~${key}`).join(" ")})`,
			]);

			await pair.publishToTroubled();

			expect(await pair.ends()).toEqual({
				troubled: endedByReply("permission", "NOPERM"),
				healthy,
			});
		});
	});

	describe("when the server refuses one of two instances the trim of a topic both use", () => {
		const MAX_AGE_MS = 60_000;
		const NEXT_SWEEP_AFTER_MS = shortestSweepDelayMs(MAX_AGE_MS);

		it("reports the refusal once and trims no more, while the other instance sweeps the topic", async () => {
			await using user = await server.userWithout("xtrim");
			const topic = uniqueTopic();
			const retention = Retention.window({ maxAgeMs: MAX_AGE_MS });
			const refusedClock = new FakeClock();
			const refusedProbe = new FakeProbe();
			const refused = instances.open(
				{ url: user.url },
				{ clock: refusedClock, probe: refusedProbe, random: new FakeRandom(0) },
			);
			refused.topic(topic.name, { retention });
			await refused.start();
			const stream = topicStreamKey(topic);
			await server.streams.storeAt(stream, [1, 2, 3]);
			await server.groupOf(chargeOf(topic)).create();
			refusedClock.advance(NEXT_SWEEP_AFTER_MS);
			await pollUntil(
				"the refused instance reports its sweep refused",
				() => refusedProbe.sweepFailedCalls.length > 0,
				5_000,
				systemClock,
			);

			const sweepingClock = new FakeClock();
			const sweeping = instances.open(
				{},
				{ clock: sweepingClock, random: new FakeRandom(0) },
			);
			sweeping.topic(topic.name, { retention });
			await sweeping.start();
			sweepingClock.advance(NEXT_SWEEP_AFTER_MS);
			await server.streams.untilEmpty(stream);
			await server.streams.storeAt(stream, [4, 5, 6]);
			refusedClock.advance(NEXT_SWEEP_AFTER_MS);
			await pollUntil(
				"the refused instance reads the totals the other instance counted",
				() => refused.status().gaps.length > 0,
				5_000,
				systemClock,
			);

			expect({
				failures: refusedProbe.sweepFailedCalls.map(({ error }) => error),
				deniedTrims: await denialsLogged(server.client, {
					user: user.name,
					keyOrCommand: "xtrim",
				}),
			}).toEqual({
				failures: [
					expect.objectContaining({
						name: "SweepRefusedError",
						reason: "permission",
					}),
				],
				deniedTrims: 1,
			});
		});
	});
});
