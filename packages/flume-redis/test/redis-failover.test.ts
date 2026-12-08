import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { broadcastThresholdMs, SystemRandom } from "@joaofnds/flume";
import {
	FaultProxy,
	failoverScenario,
	pollUntil,
	RedisReplication,
} from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { redisBroker } from "../src/index";
import { positionsIn, storedEventsIn } from "./support/redis-reads";
import { deliveryCountIn, settledIn } from "./support/replica-reads";

const REPLICATION_FILE = join(__dirname, "..", "replication.yaml");
const LEASE_MS = 5_000;
/** How often the retention sweep observes broadcast positions on a topic that keeps a minute of messages. */
const OBSERVATION_PERIOD_MS = 6_000;

const random = new SystemRandom();

describe("RedisBroker across a failover", () => {
	let replication: RedisReplication;
	let primaryUrl: string;
	let replicaUrl: string;
	let replica: ReturnType<typeof createClient>;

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
		);
	}, 120_000);

	afterEach(async () => {
		replica.destroy();
		await replication[Symbol.asyncDispose]();
	});

	it("resumes consumption on the promoted replica, which delivers the held event again and fences its paused holder", async () => {
		using holderEndpoint = await FaultProxy.start(primaryUrl);
		using claimantEndpoint = await FaultProxy.start(primaryUrl);
		const endpoints = [holderEndpoint, claimantEndpoint];

		const evidence = await failoverScenario({
			topic: `orders.${random.id()}`,
			leaseMs: LEASE_MS,
			settleWithinMs: LEASE_MS + 15_000,
			runOnForMs: broadcastThresholdMs(LEASE_MS) + 2 * OBSERVATION_PERIOD_MS,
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
				await replication.pausePrimary();
				for (const endpoint of endpoints) {
					endpoint.refuseNew();
					endpoint.sever();
				}
				await replica.sendCommand(["REPLICAOF", "NO", "ONE"]);
				for (const endpoint of endpoints) {
					endpoint.retarget(replicaUrl);
					endpoint.acceptNew();
				}
			},
		});

		expect({
			...evidence,
			storedAfterFailover: evidence.storedAfterFailover > 0,
		}).toEqual({
			held: { deliveries: 3, effects: 1, parking: 0 },
			extensionsAfterFailover: ["fenced"],
			holderAcknowledgements: 1,
			heldPendingAfterAcknowledgement: 0,
			repeatedAfterSettling: [],
			storedAfterFailover: true,
		});
	}, 180_000);
});
