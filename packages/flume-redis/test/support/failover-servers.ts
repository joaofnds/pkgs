import { join } from "node:path";
import { Clock, Random, Topic } from "@joaofnds/flume";
import {
	elapsed,
	FaultProxy,
	pollUntil,
	RedisReplication,
} from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { parkingStreamKey, topicStreamKey } from "../../src/redis-keys";
import { billingSubscription } from "./billing-subscription";
import { maxmemoryNear } from "./maxmemory-near";
import { RedisClient } from "./redis-client";
import { usedMemory } from "./used-memory";

const REPLICATION_FILE = join(__dirname, "..", "..", "replication.yaml");
const GUARD_THRESHOLD = 0.9;
/** Any smaller, and what one server holds alone could put the other under the share its guard refuses at. */
const FILLER_BYTES = 32 * 1024 * 1024;
const FILLER_KEY = "flume-test-filler";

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

	static async start(random: Random, clock: Clock): Promise<FailoverServers> {
		await using starting = new AsyncDisposableStack();
		const replication = starting.use(
			await RedisReplication.start(REPLICATION_FILE, random),
		);
		const primaryUrl = await replication.url("primary");
		const replicaUrl = await replication.url("replica");
		const replica: RedisClient = createClient({ url: replicaUrl });

		starting.defer(() => replica.destroy());
		await replica.connect();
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

	async endpoint(): Promise<FaultProxy> {
		const endpoint = this.resources.use(
			await FaultProxy.start(this.primaryUrl),
		);

		this.endpoints.push(endpoint);

		return endpoint;
	}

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
			const primaryMaxmemory = maxmemoryNear(used);
			// Equal limits could not tell which server a guard read.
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

	async freeMemory(): Promise<void> {
		await this.replica.del(FILLER_KEY);
	}

	async storedOnReplica(topic: string): Promise<number> {
		return this.replica.xLen(topicStreamKey(new Topic(topic)));
	}

	async parkedOnReplica({
		topic,
		subscription,
	}: {
		readonly topic: string;
		readonly subscription: string;
	}): Promise<number> {
		return this.replica.xLen(
			parkingStreamKey(billingSubscription(new Topic(topic), subscription)),
		);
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
