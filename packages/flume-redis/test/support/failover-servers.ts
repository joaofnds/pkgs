import { join } from "node:path";
import { Clock, Random, Topic } from "@joaofnds/flume";
import {
	elapsed,
	FaultProxy,
	pollUntil,
	RedisReplication,
} from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { topicStreamKey } from "../../src/redis-keys";
import { RedisClient } from "./redis-reads";
import { usedMemory } from "./used-memory";

const REPLICATION_FILE = join(__dirname, "..", "..", "replication.yaml");
/** Where memory sits against maxmemory once filled: above the guard's 90%, and below maxmemory, so each server still takes writes. */
const NEAR_MAXMEMORY = 0.95;
/** The guard's threshold, as a share of maxmemory. */
const GUARD_THRESHOLD = 0.9;
/** A value large enough that what the two servers hold apart from the data they share is small beside it. */
const FILLER_BYTES = 32 * 1024 * 1024;
const FILLER_KEY = "flume-test-filler";

/** A Redis primary and its replica, reached through endpoints that a failover points from the one to the other. */
export class FailoverServers implements AsyncDisposable {
	readonly replica: RedisClient;
	private readonly replication: RedisReplication;
	private readonly primaryUrl: string;
	private readonly replicaUrl: string;
	private readonly clock: Clock;
	private readonly resources: AsyncDisposableStack;
	private readonly endpoints: FaultProxy[] = [];

	private constructor(props: {
		readonly replica: RedisClient;
		readonly replication: RedisReplication;
		readonly primaryUrl: string;
		readonly replicaUrl: string;
		readonly clock: Clock;
		readonly resources: AsyncDisposableStack;
	}) {
		this.replica = props.replica;
		this.replication = props.replication;
		this.primaryUrl = props.primaryUrl;
		this.replicaUrl = props.replicaUrl;
		this.clock = props.clock;
		this.resources = props.resources;
	}

	/** Starts both servers, and returns once the replica follows the primary. */
	static async start(random: Random, clock: Clock): Promise<FailoverServers> {
		await using starting = new AsyncDisposableStack();
		const replication = starting.use(
			await RedisReplication.start(REPLICATION_FILE, random),
		);
		const primaryUrl = await replication.url("primary");
		const replicaUrl = await replication.url("replica");
		const replica: RedisClient = createClient({ url: replicaUrl });
		await replica.connect();
		starting.defer(() => replica.destroy());
		await pollUntil(
			"the replica finishes its first sync and follows the primary",
			async () =>
				/^master_link_status:up/m.test(await replica.info("replication")),
			30_000,
			clock,
		);

		return new FailoverServers({
			replica,
			replication,
			primaryUrl,
			replicaUrl,
			clock,
			resources: starting.move(),
		});
	}

	/** Opens an endpoint that forwards to the primary, and to the promoted replica after a failover. */
	async endpoint(): Promise<FaultProxy> {
		const endpoint = this.resources.use(
			await FaultProxy.start(this.primaryUrl),
		);
		this.endpoints.push(endpoint);
		return endpoint;
	}

	/** Pauses the primary, as one that stopped answering, and refuses every connection for `outageMs` before the replica is promoted and takes them. */
	async failOver({ outageMs }: { readonly outageMs: number }): Promise<void> {
		await this.replication.pausePrimary();
		for (const endpoint of this.endpoints) {
			endpoint.refuseNew();
			endpoint.sever();
		}

		await elapsed(outageMs, this.clock);

		await this.replica.sendCommand(["REPLICAOF", "NO", "ONE"]);
		for (const endpoint of this.endpoints) {
			endpoint.retarget(this.replicaUrl);
			endpoint.acceptNew();
		}
	}

	/** Promotes the replica and makes the primary follow it, with every open connection left to the server it reached, as a planned switchover does. */
	async switchOver(): Promise<void> {
		const primary: RedisClient = createClient({ url: this.primaryUrl });
		await primary.connect();
		try {
			await this.replica.sendCommand(["REPLICAOF", "NO", "ONE"]);
			await primary.sendCommand(["REPLICAOF", "127.0.0.1", "1"]);
			for (const endpoint of this.endpoints) endpoint.retarget(this.replicaUrl);
		} finally {
			primary.destroy();
		}
	}

	/** Fills memory on the primary, which the replica replicates, and sets a maxmemory on each server that puts it above the guard's threshold. Returns the replica's maxmemory, one byte more than the primary's, so the figure a guard shows says which server it read. */
	async fillMemory(): Promise<number> {
		const primary: RedisClient = createClient({ url: this.primaryUrl });
		await primary.connect();
		try {
			await primary.setRange(FILLER_KEY, FILLER_BYTES, "x");
			await pollUntil(
				"the replica holds the filler",
				async () => (await this.replica.strLen(FILLER_KEY)) > FILLER_BYTES,
				10_000,
				this.clock,
			);

			const used = Math.max(
				await usedMemory(primary),
				await usedMemory(this.replica),
			);
			const primaryMaxmemory = Math.ceil(used / NEAR_MAXMEMORY);
			const replicaMaxmemory = primaryMaxmemory + 1;
			await limitMemory(primary, primaryMaxmemory);
			await limitMemory(this.replica, replicaMaxmemory);

			const held = await usedMemory(this.replica);
			if (held < replicaMaxmemory * GUARD_THRESHOLD)
				throw new Error(
					`the replica holds ${held} of a maxmemory of ${replicaMaxmemory}, below the guard's threshold`,
				);

			return replicaMaxmemory;
		} finally {
			primary.destroy();
		}
	}

	/** Takes the filler off the promoted replica, which leaves its memory below the guard's threshold. */
	async freeMemory(): Promise<void> {
		await this.replica.del(FILLER_KEY);
	}

	/** How many messages of the topic the replica holds. */
	async storedOnReplica(topic: string): Promise<number> {
		return this.replica.xLen(topicStreamKey(new Topic(topic)));
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.resources.disposeAsync();
	}
}

async function limitMemory(client: RedisClient, bytes: number): Promise<void> {
	await client.configSet({
		maxmemory: String(bytes),
		"maxmemory-policy": "noeviction",
	});
}
