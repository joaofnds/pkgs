import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Retention, SystemClock, TopologyLostError } from "@joaofnds/flume";
import { FakeClock, FakeProbe, FakeRandom } from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import { RedisBroker } from "../../src/redis-broker";
import { redriveStreamKey, topicStreamKey } from "../../src/redis-keys";
import { BillingInstances } from "../support/billing-instances";
import { chargeOf } from "../support/charge-of";
import { denialsLogged } from "../support/denials-logged";
import { failedWithReply } from "../support/failed-with-reply";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { RefusedBesideHealthy } from "../support/refused-beside-healthy";
import { uniqueTopic } from "../support/unique-topic";

const systemClock = new SystemClock();

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers();
	const instances = new BillingInstances();

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(async () => {
		await instances.stop();
		await brokers.close();
	});

	afterAll(() => server.disconnect());

	describe("when the server refuses one subscription for good", () => {
		const lost = expect.objectContaining({
			status: "terminal",
			reason: "lost",
			cause: expect.any(TopologyLostError),
		});

		it("ends only the subscription whose group was deleted, as lost", async () => {
			const pair = await RefusedBesideHealthy.start(brokers);

			await server.groupOf(pair.refusedSub).destroy();

			expect([await pair.refusedEnd, await pair.healthyReceives()]).toEqual([
				lost,
				[new Uint8Array([2]), "running"],
			]);
		});

		it("ends only the subscription whose redrive group was deleted, as lost", async () => {
			const pair = await RefusedBesideHealthy.start(brokers);

			await server.redriveGroupOf(pair.refusedSub).destroy();

			expect([await pair.refusedEnd, await pair.healthyReceives()]).toEqual([
				lost,
				[new Uint8Array([2]), "running"],
			]);
		});

		it("ends only the subscription whose redrive stream was deleted, as lost", async () => {
			const pair = await RefusedBesideHealthy.start(brokers);

			await server.client.del(redriveStreamKey(pair.refusedSub));

			expect([await pair.refusedEnd, await pair.healthyReceives()]).toEqual([
				lost,
				[new Uint8Array([2]), "running"],
			]);
		});

		it("ends only the subscription whose topic stream was deleted, as lost", async () => {
			const pair = await RefusedBesideHealthy.start(brokers);

			await server.client.del(pair.refusedKey);

			expect([await pair.refusedEnd, await pair.healthyReceives()]).toEqual([
				lost,
				[new Uint8Array([2]), "running"],
			]);
		});

		it("ends only the subscription whose stream key holds another type", async () => {
			const pair = await RefusedBesideHealthy.start(brokers);

			await server.client
				.multi()
				.del(pair.refusedKey)
				.set(pair.refusedKey, "not a stream")
				.exec();

			expect([await pair.refusedEnd, await pair.healthyReceives()]).toEqual([
				failedWithReply("WRONGTYPE"),
				[new Uint8Array([2]), "running"],
			]);
		});

		it("ends only the subscription whose key permission was revoked", async () => {
			await using user = await server.unrestrictedUser();
			const pair = await RefusedBesideHealthy.start(brokers, user.url);

			await server.client.aclSetUser(user.name, [
				"resetkeys",
				...pair.healthyKeys.map((key) => `~${key}`),
			]);

			expect([await pair.refusedEnd, await pair.healthyReceives()]).toEqual([
				failedWithReply("NOPERM"),
				[new Uint8Array([2]), "running"],
			]);
		});

		it("ends only the subscription that may no longer acknowledge", async () => {
			await using user = await server.unrestrictedUser();
			const pair = await RefusedBesideHealthy.start(brokers, user.url);
			await server.client.aclSetUser(user.name, [
				"-xack",
				`(+xack ${pair.healthyKeys.map((key) => `~${key}`).join(" ")})`,
			]);

			await pair.publishToRefused();

			expect([await pair.refusedEnd, await pair.healthyReceives()]).toEqual([
				failedWithReply("NOPERM"),
				[new Uint8Array([2]), "running"],
			]);
		});
	});

	describe("when the server refuses one of two instances the trim of a topic both use", () => {
		const MAX_AGE_MS = 60_000;
		/** The delay of each sweep under `FakeRandom(0)`: the shortest share of the period, 80%, where the period is a tenth of the age. */
		const ONE_PERIOD_MS = 0.8 * (MAX_AGE_MS / 10);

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
			refusedClock.advance(ONE_PERIOD_MS);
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
			sweepingClock.advance(ONE_PERIOD_MS);
			await server.streams.untilEmpty(stream);
			await server.streams.storeAt(stream, [4, 5, 6]);
			refusedClock.advance(ONE_PERIOD_MS);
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
					object: "xtrim",
				}),
			}).toEqual({
				failures: [
					{
						name: "SweepRefusedError",
						message: expect.stringMatching(
							/^sweep refused for permission: .*NOPERM /,
						),
						reason: "permission",
						stack: expect.any(String),
					},
				],
				deniedTrims: 1,
			});
		});
	});
});
