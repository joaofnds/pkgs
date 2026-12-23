import { SHORTEST_PERIOD_SHARE, Topic } from "@joaofnds/flume";
import { claimKey, KeyClaim } from "./key-claim";
import { RedisConnection } from "./redis-connection";
import { sweepLockKey } from "./redis-keys";
import { SweepTransactions } from "./sweep-transactions";

/** It saves duplicate work alone, since every step of a sweep is correct without it. */
export class SweepLock {
	constructor(
		private readonly control: RedisConnection,
		private readonly transactions: SweepTransactions,
		private readonly instanceId: string,
	) {}

	/** The lock ends before its holder's next sweep is due, which would otherwise find it held and skip the period. */
	claim(topic: Topic, periodMs: number): Promise<KeyClaim> {
		return claimKey(this.control, {
			key: sweepLockKey(topic),
			holder: this.instanceId,
			ttlMs: Math.floor(SHORTEST_PERIOD_SHARE * periodMs),
		});
	}

	async release(topic: Topic): Promise<void> {
		const lock = sweepLockKey(topic);
		try {
			await this.transactions.runSweepWork(async (connection) => {
				await connection.watch(lock);

				if ((await connection.get(lock)) !== this.instanceId) return;

				await connection.multi().del(lock).exec();
			});
		} catch {
			// A failed release must not hide the sweep's failure, and the lock expires within the period.
		}
	}
}
