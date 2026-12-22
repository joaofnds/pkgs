import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
	Flume,
	PermanentFailure,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import {
	elapsed,
	FaultProxy,
	failoverScenario,
	pollUntil,
	RedisReplication,
} from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { redisBroker } from "../src/index";
import { topicStreamKey } from "../src/redis-keys";
import { MEMORY_READ_INTERVAL_MS } from "../src/redis-memory-guard";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { refusal, refusedWithin } from "./support/emit-refusal";
import { positionsIn, storedEventsIn } from "./support/redis-reads";
import { deliveryCountIn, settledIn } from "./support/replica-reads";

const REPLICATION_FILE = join(__dirname, "..", "replication.yaml");
const LEASE_MS = 5_000;
/** Where memory sits against maxmemory on both servers: above the guard's 90%, and below maxmemory, so each still takes writes. */
const NEAR_MAXMEMORY = 0.95;
/** The guard's threshold, as a share of maxmemory. */
const GUARD_THRESHOLD = 0.9;
/** A value large enough that what the two servers hold apart from the data they share is small beside it. */
const FILLER_BYTES = 32 * 1024 * 1024;
const FILLER_KEY = "flume-test-filler";
/** A read once a second, plus what one read and one emit take. */
const REFUSAL_WITHIN_MS = MEMORY_READ_INTERVAL_MS + 500;
/** Long enough that the guard reads while no server answers. */
const OUTAGE_MS = 2 * MEMORY_READ_INTERVAL_MS;
/** What the failover, the broker's reconnect and the guard's next read may take together. */
const GUARD_READS_PROMOTED_WITHIN_MS = 30_000;

const systemClock = new SystemClock();
const random = new SystemRandom();

type RedisClient = ReturnType<typeof createClient>;

/** The number INFO reports for `field`. */
function infoNumber(info: string, field: string): number {
	const value = new RegExp(`^${field}:(\\d+)\\r?$`, "m").exec(info)?.[1];
	if (value === undefined) throw new Error(`INFO reports no ${field}`);

	return Number(value);
}

describe("RedisBroker across a failover", () => {
	let replication: RedisReplication;
	let primaryUrl: string;
	let replicaUrl: string;
	let replica: RedisClient;
	let flumes: Flume[] = [];
	let endpoints: FaultProxy[] = [];

	beforeEach(async () => {
		replication = await RedisReplication.start(REPLICATION_FILE, random);
		primaryUrl = await replication.url("primary");
		replicaUrl = await replication.url("replica");
		replica = createClient({ url: replicaUrl });
		await replica.connect();
		await pollUntil(
			"the replica finishes its first sync and follows the primary",
			async () =>
				/^master_link_status:up/m.test(await replica.info("replication")),
			30_000,
			systemClock,
		);
	}, 120_000);

	afterEach(async () => {
		const stops = await Promise.allSettled(flumes.map((flume) => flume.stop()));
		flumes = [];
		for (const endpoint of endpoints) endpoint[Symbol.dispose]();
		endpoints = [];
		replica.destroy();
		await replication[Symbol.asyncDispose]();

		const failures = stops.flatMap((stop) =>
			stop.status === "rejected" ? [stop.reason] : [],
		);
		if (failures.length > 0)
			throw new AggregateError(failures, "an instance failed to stop");
	});

	/** An endpoint forwarding to the primary, closed once the test's instances have stopped. */
	async function endpointToPrimary(): Promise<FaultProxy> {
		const endpoint = await FaultProxy.start(primaryUrl);
		endpoints.push(endpoint);
		return endpoint;
	}

	/** An instance on the topic through `endpoint`, stopped after the test. */
	function instance(
		topic: string,
		endpoint: FaultProxy,
		probe: FakeProbe = new FakeProbe(),
	): Flume {
		const flume = new Flume({
			namespace: "billing",
			broker: redisBroker({
				url: endpoint.url,
				probe: new RecordingBrokerProbe(),
			}),
			probe,
		});
		flumes.push(flume);
		flume.topic(topic);
		return flume;
	}

	/** Pauses the primary, as one that stopped answering, and cuts every endpoint's connections. */
	async function losePrimary(forwarding: readonly FaultProxy[]): Promise<void> {
		await replication.pausePrimary();
		for (const endpoint of forwarding) {
			endpoint.refuseNew();
			endpoint.sever();
		}
	}

	/** Promotes the replica and points every endpoint at it. */
	async function promoteReplica(
		forwarding: readonly FaultProxy[],
	): Promise<void> {
		await replica.sendCommand(["REPLICAOF", "NO", "ONE"]);
		for (const endpoint of forwarding) {
			endpoint.retarget(replicaUrl);
			endpoint.acceptNew();
		}
	}

	/** Fills memory on the primary, which the replica replicates, and sets a maxmemory on each server that puts it above the guard's threshold. Fails the run unless the replica's memory is above it. Returns the replica's maxmemory, one byte more than the primary's, so the figure a guard shows says which server it read. */
	async function memoryNearMaxmemoryOnBoth(): Promise<number> {
		const primary = createClient({ url: primaryUrl });
		await primary.connect();
		try {
			await primary.setRange(FILLER_KEY, FILLER_BYTES, "x");
			await pollUntil(
				"the replica holds the filler",
				async () => (await replica.strLen(FILLER_KEY)) > FILLER_BYTES,
				10_000,
				systemClock,
			);
			const used = [
				infoNumber(await primary.info("memory"), "used_memory"),
				infoNumber(await replica.info("memory"), "used_memory"),
			];
			const primaryMaxmemory = Math.ceil(Math.max(...used) / NEAR_MAXMEMORY);
			const replicaMaxmemory = primaryMaxmemory + 1;
			await primary.configSet({
				maxmemory: String(primaryMaxmemory),
				"maxmemory-policy": "noeviction",
			});
			await replica.configSet({
				maxmemory: String(replicaMaxmemory),
				"maxmemory-policy": "noeviction",
			});

			const held = infoNumber(await replica.info("memory"), "used_memory");
			if (held < replicaMaxmemory * GUARD_THRESHOLD)
				throw new Error(
					`the replica holds ${held} of a maxmemory of ${replicaMaxmemory}, below the guard's threshold`,
				);

			return replicaMaxmemory;
		} finally {
			primary.destroy();
		}
	}

	async function storedOnReplica(topic: string): Promise<number> {
		return replica.xLen(topicStreamKey(new Topic(topic)));
	}

	it("resumes consumption on the promoted replica, which delivers the held event again and fences its paused holder", async () => {
		const holderEndpoint = await endpointToPrimary();
		const claimantEndpoint = await endpointToPrimary();

		const evidence = await failoverScenario({
			clock: systemClock,
			random,
			topic: `orders.${random.id()}`,
			leaseMs: LEASE_MS,
			settleWithinMs: LEASE_MS + 15_000,
			storedEvents: storedEventsIn((read) => read(replica)),
			positions: positionsIn((read) => read(replica)),
			broker: (role) =>
				redisBroker({
					url: role === "holder" ? holderEndpoint.url : claimantEndpoint.url,
					confirm: { replicas: 1 },
				}),
			stopReplication: async () => {
				await replica.sendCommand(["REPLICAOF", "127.0.0.1", "1"]);
			},
			deliveryCountOnReplica: deliveryCountIn((read) => read(replica)),
			settledOnReplica: settledIn((read) => read(replica)),
			stallHolder: async () => holderEndpoint.stall(),
			resumeHolder: async () => holderEndpoint.resume(),
			failover: async () => {
				await losePrimary([holderEndpoint, claimantEndpoint]);
				await promoteReplica([holderEndpoint, claimantEndpoint]);
			},
		});

		expect({
			...evidence,
			storedAfterFailover: evidence.storedAfterFailover > 0,
		}).toEqual({
			held: { deliveries: 3, effects: 1, parking: 0 },
			extensionsAfterFailover: ["fenced"],
			holderAcknowledgements: 1,
			holderHandBacks: 0,
			repeatedAfterSettling: [],
			storedAfterFailover: true,
		});
	}, 180_000);

	it("refuses every emit for memory across the failover, and accepts emits within a guard read of memory on the promoted replica falling below the threshold", async () => {
		const endpoint = await endpointToPrimary();
		const topic = `orders.${random.id()}`;
		const flume = instance(topic, endpoint);
		await flume.start();
		await flume.emit(topic, 1);
		const promotedMaxmemory = await memoryNearMaxmemoryOnBoth();
		await refusedWithin(flume, { topic, reason: "memory" }, systemClock);
		const storedBefore = await storedOnReplica(topic);
		const outcomes = new Set<unknown>();
		async function emitted(): Promise<void> {
			outcomes.add(await refusal(flume.emit(topic, 1)));
		}

		async function failOver(): Promise<void> {
			await losePrimary([endpoint]);
			await elapsed(OUTAGE_MS, systemClock);
			await promoteReplica([endpoint]);
		}

		await Promise.all([
			failOver(),
			pollUntil(
				"the guard reads the promoted replica's memory",
				async () => {
					await emitted();
					return flume.status().memory?.maxBytes === promotedMaxmemory;
				},
				GUARD_READS_PROMOTED_WITHIN_MS,
				systemClock,
			),
		]);
		await emitted();
		const storedWhileRefused = (await storedOnReplica(topic)) - storedBefore;
		await replica.del(FILLER_KEY);
		await pollUntil(
			"an emit is stored",
			async () => (await refusal(flume.emit(topic, 1))) === "stored",
			REFUSAL_WITHIN_MS,
			systemClock,
		);

		expect({ outcomes, storedWhileRefused }).toEqual({
			outcomes: new Set(["memory"]),
			storedWhileRefused: 0,
		});
	}, 120_000);

	it("parks a failing delivery on the promoted replica while it refuses emits for memory", async () => {
		const endpoint = await endpointToPrimary();
		const topic = `orders.${random.id()}`;
		const flumeProbe = new FakeProbe();
		const flume = instance(topic, endpoint, flumeProbe);
		const charging = Promise.withResolvers<void>();
		const fails = Promise.withResolvers<void>();
		flume.on(topic, "charge", {
			handle: async () => {
				charging.resolve();
				await fails.promise;
				throw new PermanentFailure("the order cannot be charged");
			},
		});
		await flume.start();
		await flume.emit(topic, "order-1");
		await charging.promise;
		const promotedMaxmemory = await memoryNearMaxmemoryOnBoth();
		await losePrimary([endpoint]);
		await promoteReplica([endpoint]);
		await pollUntil(
			"the guard reads the promoted replica's memory",
			() => flume.status().memory?.maxBytes === promotedMaxmemory,
			GUARD_READS_PROMOTED_WITHIN_MS,
			systemClock,
		);
		await refusedWithin(flume, { topic, reason: "memory" }, systemClock);

		fails.resolve();

		await pollUntil(
			"the order is parked",
			() => flumeProbe.parkedCalls.length > 0,
			10_000,
			systemClock,
		);
	}, 120_000);
});
