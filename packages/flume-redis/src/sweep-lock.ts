import { SHORTEST_SWEEP_SHARE, Topic } from "@joaofnds/flume";
import { RedisConnection } from "./redis-connection";
import { sweepLockKey } from "./redis-keys";
import { isErrorCode } from "./reply-codes";
import { SweepTransactions } from "./sweep-transactions";

export type SweepClaim = "claimed" | "held" | "refused";

/** Keeps the instances of a topic from sweeping it twice in one period. It saves duplicate work alone, since every step of a sweep is correct without it. */
export class SweepLock {
	constructor(
		private readonly control: RedisConnection,
		private readonly transactions: SweepTransactions,
		private readonly instanceId: string,
	) {}

	/** The lock ends before its holder's next sweep is due, which would otherwise find it held and skip the period. */
	async claim(topic: Topic, periodMs: number): Promise<SweepClaim> {
		try {
			const reply = await this.control.set(
				sweepLockKey(topic),
				this.instanceId,
				{
					condition: "NX",
					expiration: {
						type: "PX",
						value: Math.floor(SHORTEST_SWEEP_SHARE * periodMs),
					},
				},
			);

			return reply === null ? "held" : "claimed";
		} catch (cause) {
			if (isErrorCode(cause, "OOM")) return "refused";

			throw cause;
		}
	}

	/** Frees the topic for another instance to sweep this period. */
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
