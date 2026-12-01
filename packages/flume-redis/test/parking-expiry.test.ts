import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Flume,
	JsonCodec,
	PermanentFailure,
	SystemClock,
} from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { FakeProbe } from "@joaofnds/flume/testing";
import { waitFor } from "@joaofnds/flume-tck";
import { createClient, ErrorReply } from "redis";
import { RedisStreamsBroker } from "../src";
import { RedisParkingOperator } from "../src/operator";
import { RedisAddresses } from "../src/redis-addresses";
import { redisNow } from "../src/redis-parking-native";
import { RedisRetentionOperator } from "../src/redis-retention-operator";
import { RedisTopologyOperator } from "../src/redis-topology-operator";
import { fixtureManifest, REDIS_URL } from "./support/harness";

const EPISODE_MS = 1000;
const LEASE_MS = 15000;
const HANDLER_DEADLINE_MS = 1000;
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
	const reclaim = { minIdleTime: LEASE_MS, interval: 250, staggerMs: 0 };
	const journal = DeploymentJournal.create(join(directory, "journal"), "redis");
	const manifest = fixtureManifest([
		{
			name: "jobs",
			subscriptions: [
				{
					name: "worker",
					execution: { handlerDeadlineMs: HANDLER_DEADLINE_MS },
					parkingRetry: { episodeTimeoutMs: EPISODE_MS },
				},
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
	const member = subscriptions[0];
	const parking = member.parking;
	const addresses = new RedisAddresses(manifest.generation);
	const source = addresses.stream(topic);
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
		member,
		parking,
		operator: () => operatorOver(client),
		parkingOperator: () =>
			new RedisParkingOperator(client, manifest, registration, reclaim),
		worker: async () => {
			const broker = new RedisStreamsBroker({
				manifest,
				registration,
				reclaim,
				redis: { url: REDIS_URL },
				readTimeout: 25,
			});
			const app = new Flume({
				broker,
				namespace: topic.name,
				clock: new SystemClock(),
				codec: new JsonCodec(),
				probe: new FakeProbe(),
			});
			app.on(member, {
				async handle() {
					throw new PermanentFailure("unfulfillable");
				},
			});
			await broker.connect();
			await app.start();
			return {
				fail: async () => {
					await app.emit(topic.name, "unfulfillable");
					const [newest] =
						(await client.xRevRange(source, "+", "-", { COUNT: 1 })) ?? [];
					return newest.id;
				},
				async [Symbol.asyncDispose]() {
					await app.stop();
					await broker.close();
				},
			};
		},
		hideSink: () => client.rename(sink, `${sink}:hidden`),
		restoreSink: () => client.rename(`${sink}:hidden`, sink),
		redeliver: async () => {
			const group = addresses.group(member, "");
			for (const entry of await client.xPendingRange(
				source,
				group,
				"-",
				"+",
				16,
			))
				await client.sendCommand([
					"XCLAIM",
					source,
					group,
					entry.consumer,
					"0",
					entry.id,
					"IDLE",
					String(2 * LEASE_MS),
					"JUSTID",
				]);
		},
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
				const denied = await redis.operatorDenied("xtrim");
				const now = await redis.redisTime();
				await redis.park(now - RETENTION_MS - MARGIN_MS);
				const younger = await redis.park(
					now - RETENTION_MS + CAPTURE_WINDOW_MS,
				);
				const request = {
					retentionMs: RETENTION_MS,
					expectedRevision: redis.revision(),
				};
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

				await expect(expiry).rejects.toMatchObject({
					name: "InvalidFlumeConfigurationError",
					field: "redis.expireParked.retentionMs",
					requirement: `an integer above ${FLOOR_MS} ms, the parking episode plus the lease, and at most ${YEAR_MS} ms`,
				});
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

		describe("when maxEntries is not an integer from 1 through 64", () => {
			it.each([0, 65, 1.5])("refuses %p", async (maxEntries) => {
				await using redis = await provisioned();

				const expiry = redis.operator().expireParked(redis.parking, {
					retentionMs: RETENTION_MS,
					expectedRevision: redis.revision(),
					maxEntries,
				});

				await expect(expiry).rejects.toMatchObject({
					name: "InvalidFlumeConfigurationError",
					field: "redis.expireParked.maxEntries",
					requirement: "an integer from 1 through 64",
				});
			});
		});

		describe("when a recovery trial parks a record after the sink was refused for longer than the retention", () => {
			it("keeps the record", async () => {
				await using redis = await provisioned();
				await using worker = await redis.worker();
				await redis.hideSink();
				const position = await worker.fail();
				await waitFor(
					async () =>
						(
							await redis
								.parkingOperator()
								.inspect(redis.member, "live", position)
						)?.issue === "missing",
				);
				const refusal = await redis
					.parkingOperator()
					.inspect(redis.member, "live", position);
				const refusedAt = await redis.redisTime();
				await waitFor(
					async () => (await redis.redisTime()) > refusedAt + RETENTION_MS,
					{ timeout: RETENTION_MS + MARGIN_MS },
				);
				await redis.restoreSink();
				await redis
					.parkingOperator()
					.retryAfterRecovery(
						redis.member,
						"live",
						position,
						String(refusal?.token),
					);
				await redis.redeliver();
				await waitFor(async () => (await redis.parkedIds())?.length === 1);

				await redis.operator().expireParked(redis.parking, {
					retentionMs: RETENTION_MS,
					expectedRevision: redis.revision(),
				});

				expect(await redis.parkedIds()).toHaveLength(1);
			}, 30_000);
		});

		describe("when the topic is a live route", () => {
			it("refuses it", async () => {
				await using redis = await provisioned();

				const expiry = redis.operator().expireParked(redis.live, {
					retentionMs: RETENTION_MS,
					expectedRevision: redis.revision(),
				});

				await expect(expiry).rejects.toMatchObject({
					name: "TopologyMismatchError",
					field: "redis.expireParked.parking",
					requirement: "a declared member parking address",
				});
			});
		});
	});

	describe("trim", () => {
		describe("when maxEntries is not an integer from 1 through 64", () => {
			it.each([0, 65, 1.5])("refuses %p", async (maxEntries) => {
				await using redis = await provisioned();

				const trim = redis
					.operator()
					.trim(redis.live, redis.revision(), maxEntries);

				await expect(trim).rejects.toMatchObject({
					name: "InvalidFlumeConfigurationError",
					field: "redis.trim.maxEntries",
					requirement: "an integer from 1 through 64",
				});
			});
		});
	});

	describe("trimReplay", () => {
		describe("when maxEntries is not an integer from 1 through 64", () => {
			it.each([0, 65, 1.5])("refuses %p", async (maxEntries) => {
				await using redis = await provisioned();

				const trim = redis
					.operator()
					.trimReplay(redis.parking, redis.revision(), maxEntries);

				await expect(trim).rejects.toMatchObject({
					name: "InvalidFlumeConfigurationError",
					field: "redis.trimReplay.maxEntries",
					requirement: "an integer from 1 through 64",
				});
			});
		});
	});
});
