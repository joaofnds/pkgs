import { Topic } from "@joaofnds/flume";
import { SHORTEST_PERIOD_SHARE } from "@joaofnds/flume/adapter";

import { claimKey, KeyClaim } from "./key-claim";
import { RedisConnection } from "./redis-connection";
import { sweepLockKey } from "./redis-keys";
import { SweepTransactions } from "./sweep-transactions";

export class SweepLock {
	constructor(
		private readonly control: RedisConnection,
		private readonly transactions: SweepTransactions,
		private readonly instanceId: string,
	) {}

	claim(topic: Topic, periodMs: number): Promise<KeyClaim> {
		return claimKey(this.control, {
			key: sweepLockKey(topic),
			holder: this.instanceId,
			ttlMs: Math.floor(SHORTEST_PERIOD_SHARE * periodMs),
		});
	}

	async release(topic: Topic): Promise<void> {
		const lock = sweepLockKey(topic);
		await this.transactions.runSweepWork(async (connection) => {
			await connection.watch(lock);

			const holder = await connection.get(lock);
			if (holder !== this.instanceId) return;

			await connection.multi().del(lock).exec();
		});
	}
}
