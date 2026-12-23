import { LocalBrokerLab } from "./local-broker-lab";
import { ReplicatedRedis, StoredJob } from "./replicated-redis";

export async function redisFailover(lab: LocalBrokerLab) {
	const redis = new ReplicatedRedis(lab);
	const settings = await redis.durableSettings();

	await redis.untilReplicating();

	const replicated = await replicatedDelivery(redis);

	await redis.partitionReplica();

	const primaryOnly = await redis.add("primary", "during-partition");
	const promotedProgressMs = await promote(redis, { replicated, primaryOnly });

	await readOldPrimary(redis, primaryOnly);

	return {
		settings,
		replicated: replicated.id,
		primaryOnly: primaryOnly.id,
		missingOnPromotion: 1,
		presentAfterOldPrimaryRestart: true,
		settledPendingOnReplica: replicated.id,
		promotedProgressMs,
	};
}

async function replicatedDelivery(redis: ReplicatedRedis): Promise<StoredJob> {
	const job = await redis.add("primary", "before-partition");

	await redis.eventually(() => redis.requireHeld("replica", job));
	await redis.deliverFrom("primary", job);
	await redis.eventually(() => redis.requirePending("replica", job));

	return job;
}

async function promote(
	redis: ReplicatedRedis,
	{
		replicated,
		primaryOnly,
	}: { readonly replicated: StoredJob; readonly primaryOnly: StoredJob },
): Promise<number> {
	const killedAt = performance.now();

	await redis.killPrimary();
	await redis.promoteReplica();
	await redis.requireHeld("replica", replicated);
	await redis.requireMissing("replica", primaryOnly);
	await redis.add("replica", "after-promotion");
	await redis.requirePending("replica", replicated);
	await redis.acknowledge("replica", replicated);

	return Math.ceil(performance.now() - killedAt);
}

/** The old primary restarts with its replica still disconnected, so what it holds came from its own append-only file. */
async function readOldPrimary(
	redis: ReplicatedRedis,
	primaryOnly: StoredJob,
): Promise<void> {
	await redis.startPrimary();
	await redis.eventually(() => redis.requireHeld("primary", primaryOnly));
}
