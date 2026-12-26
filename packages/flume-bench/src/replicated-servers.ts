import { resolve } from "node:path";

import { BrokerFactory, Random } from "@joaofnds/flume";
import { natsBroker } from "@joaofnds/flume-nats";
import { redisBroker } from "@joaofnds/flume-redis";
import { NatsCluster, RedisReplication } from "@joaofnds/flume-test-support";

export interface ReplicatedServers extends AsyncDisposable {
	readonly broker: BrokerFactory;
}

const STARTS: ReadonlyMap<
	string,
	(random: Random) => Promise<ReplicatedServers>
> = new Map([
	["redis", startRedis],
	["nats", startNats],
]);

export async function startServers(
	name: string,
	random: Random,
): Promise<ReplicatedServers> {
	const start = STARTS.get(name);
	if (!start) {
		throw new RangeError(
			`name the servers to run on, ${Array.from(STARTS.keys()).join(" or ")}`,
		);
	}

	return start(random);
}

/** A primary and a replica, where an emit resolves once both hold it. */
async function startRedis(random: Random): Promise<ReplicatedServers> {
	await using starting = new AsyncDisposableStack();
	const servers = starting.use(
		await RedisReplication.start(
			resolve("../flume-redis/replication.yaml"),
			random,
		),
	);
	const url = await servers.url("primary");
	const started = starting.move();

	return {
		broker: redisBroker({ url, confirm: { replicas: 1 } }),
		[Symbol.asyncDispose]: () => started.disposeAsync(),
	};
}

/** Three servers that each keep a replica, where an emit resolves once two hold it. */
async function startNats(random: Random): Promise<ReplicatedServers> {
	await using starting = new AsyncDisposableStack();
	const cluster = starting.use(
		await NatsCluster.start(resolve("../flume-nats/cluster.yaml"), random),
	);
	const servers = await Promise.all(
		NatsCluster.servers.map((server) => cluster.url(server)),
	);
	const started = starting.move();

	return {
		broker: natsBroker({ servers, replicas: 3 }),
		[Symbol.asyncDispose]: () => started.disposeAsync(),
	};
}
