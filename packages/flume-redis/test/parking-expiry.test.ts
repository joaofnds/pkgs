import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	InvalidFlumeConfigurationError,
	TopologyMismatchError,
} from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { waitFor } from "@joaofnds/flume-tck";
import { createClient, ErrorReply } from "redis";
import { RedisAddresses } from "../src/redis-addresses";
import { redisNow } from "../src/redis-parking-native";
import { RedisRetentionOperator } from "../src/redis-retention-operator";
import { RedisTopologyOperator } from "../src/redis-topology-operator";
import { fixtureManifest, REDIS_URL } from "./support/harness";

const EPISODE_MS = 1000;
const LEASE_MS = 15000;
const FLOOR_MS = EPISODE_MS + LEASE_MS;
const RETENTION_MS = FLOOR_MS + 1;
const YEAR_MS = 365 * 86_400_000;
const MARGIN_MS = 5000;
const CAPTURE_WINDOW_MS = 250;

async function provisioned() {
	const directory = await mkdtemp(join(tmpdir(), "flume-redis-expiry-"));
	const client = createClient({ url: REDIS_URL, RESP: 2 });
	await client.connect();
	const denied: { username: string; client: typeof client }[] = [];
	const reclaim = { minIdleTime: LEASE_MS };
	const journal = DeploymentJournal.create(join(directory, "journal"), "redis");
	const manifest = fixtureManifest([
		{
			name: "jobs",
			subscriptions: [
				{ name: "worker", parkingRetry: { episodeTimeoutMs: EPISODE_MS } },
			],
		},
	]);
	const registration = await new RedisTopologyOperator(
		journal,
		client,
		manifest,
		reclaim,
	).provision();
	const { topic, subscriptions } = manifest.topics[0];
	const parking = subscriptions[0].parking;
	const addresses = new RedisAddresses(manifest.generation);
	const sink = addresses.stream(parking);
	const operatorOver = (operatorClient: typeof client) =>
		new RedisRetentionOperator(
			journal,
			operatorClient,
			manifest,
			registration,
			{ before: async () => undefined },
			reclaim,
		);

	return {
		live: topic,
		parking,
		operator: () => operatorOver(client),
		operatorDenied: async (command: string) => {
			const username = crypto.randomUUID();
			const password = crypto.randomUUID();
			await client.sendCommand([
				"ACL",
				"SETUSER",
				username,
				"reset",
				"on",
				`>${password}`,
				"~*",
				"&*",
				"+@all",
				`-${command}`,
			]);
			const user = createClient({
				url: REDIS_URL,
				RESP: 2,
				username,
				password,
			});
			denied.push({ username, client: user });
			await user.connect();
			return operatorOver(user);
		},
		forgeRoute: () => client.set(addresses.routeKey(sink), "forged"),
		revision: () => journal.status().revision,
		redisTime: async () => redisNow(await client.sendCommand(["TIME"])),
		park: (ms: number) => client.xAdd(sink, `${ms}-0`, { payload: "parked" }),
		parkedIds: async () =>
			(await client.xRange(sink, "-", "+"))?.map((entry) => entry.id),
		async [Symbol.asyncDispose]() {
			for (const user of denied) {
				if (user.client.isOpen) await user.client.close();
				await client.sendCommand(["ACL", "DELUSER", user.username]);
			}
			await client.close();
			await rm(directory, { recursive: true });
		},
	};
}

describe("RedisRetentionOperator", () => {
	describe("expireParked", () => {
		it("removes parked records older than the retention and keeps younger ones", async () => {
			await using redis = await provisioned();
			const now = await redis.redisTime();
			await redis.park(now - RETENTION_MS - MARGIN_MS);
			const younger = await redis.park(now - RETENTION_MS + MARGIN_MS);

			await redis.operator().expireParked(redis.parking, {
				retentionMs: RETENTION_MS,
				expectedRevision: redis.revision(),
			});

			expect(await redis.parkedIds()).toEqual([younger]);
		});

		it("stops at maxEntries records and reports the first one it kept as the cutoff", async () => {
			await using redis = await provisioned();
			const oldest = (await redis.redisTime()) - RETENTION_MS - MARGIN_MS;
			await redis.park(oldest);
			await redis.park(oldest + 1);
			const third = await redis.park(oldest + 2);

			const result = await redis.operator().expireParked(redis.parking, {
				retentionMs: RETENTION_MS,
				expectedRevision: redis.revision(),
				maxEntries: 2,
			});

			expect(result).toEqual({ cutoff: third, removed: 2 });
			expect(await redis.parkedIds()).toEqual([third]);
		});

		describe("when an attempt fails after recording its cutoff", () => {
			it("removes below the recorded cutoff on retry", async () => {
				await using redis = await provisioned();
				const now = await redis.redisTime();
				await redis.park(now - RETENTION_MS - MARGIN_MS);
				const younger = await redis.park(
					now - RETENTION_MS + CAPTURE_WINDOW_MS,
				);
				const request = {
					retentionMs: RETENTION_MS,
					expectedRevision: redis.revision(),
				};
				const denied = await redis.operatorDenied("xtrim");
				await expect(
					denied.expireParked(redis.parking, request),
				).rejects.toBeInstanceOf(ErrorReply);
				await waitFor(
					async () => (await redis.redisTime()) > now + 2 * CAPTURE_WINDOW_MS,
				);

				await redis.operator().expireParked(redis.parking, request);

				expect(await redis.parkedIds()).toEqual([younger]);
			});
		});

		describe("when the parking route's registration differs", () => {
			it("refuses the call", async () => {
				await using redis = await provisioned();
				await redis.forgeRoute();

				const expiry = redis.operator().expireParked(redis.parking, {
					retentionMs: RETENTION_MS,
					expectedRevision: redis.revision(),
				});

				await expect(expiry).rejects.toMatchObject({ reason: "refused" });
			});

			it("refuses a retry of an attempt recorded before the change", async () => {
				await using redis = await provisioned();
				const older = await redis.park(
					(await redis.redisTime()) - RETENTION_MS - MARGIN_MS,
				);
				const request = {
					retentionMs: RETENTION_MS,
					expectedRevision: redis.revision(),
				};
				const denied = await redis.operatorDenied("xtrim");
				await expect(
					denied.expireParked(redis.parking, request),
				).rejects.toBeInstanceOf(ErrorReply);
				await redis.forgeRoute();

				const retry = redis.operator().expireParked(redis.parking, request);

				await expect(retry).rejects.toMatchObject({ reason: "refused" });
				expect(await redis.parkedIds()).toEqual([older]);
			});
		});

		describe("when the retention is not above the parking episode plus the lease, or exceeds a year", () => {
			it.each([FLOOR_MS, 1, YEAR_MS + 1])("refuses %p", async (retentionMs) => {
				await using redis = await provisioned();

				const expiry = redis.operator().expireParked(redis.parking, {
					retentionMs,
					expectedRevision: redis.revision(),
				});

				await expect(expiry).rejects.toThrow(
					new InvalidFlumeConfigurationError(
						"redis.expireParked.retentionMs",
						`an integer above ${FLOOR_MS} ms, the parking episode plus the lease, and at most ${YEAR_MS} ms`,
					),
				);
			});

			it.each([FLOOR_MS + 1, YEAR_MS])("accepts %p", async (retentionMs) => {
				await using redis = await provisioned();

				const result = await redis.operator().expireParked(redis.parking, {
					retentionMs,
					expectedRevision: redis.revision(),
				});

				expect(result).toEqual({ cutoff: null, removed: 0 });
			});
		});

		describe("when the topic is a live route", () => {
			it("refuses it", async () => {
				await using redis = await provisioned();

				const expiry = redis.operator().expireParked(redis.live, {
					retentionMs: RETENTION_MS,
					expectedRevision: redis.revision(),
				});

				await expect(expiry).rejects.toThrow(
					new TopologyMismatchError(
						"redis.expireParked.parking",
						"a declared member parking address",
					),
				);
			});
		});
	});
});
