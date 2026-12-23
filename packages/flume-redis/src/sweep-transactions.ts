import { WatchError } from "redis";
import { RedisConnection } from "./redis-connection";

const ABORTS_RETRIED = 10;

export interface SweepTransactions {
	runSweepWork<T>(
		section: (connection: RedisConnection) => Promise<T>,
	): Promise<T>;
}

export async function runUntilCommitted<T>(
	transactions: SweepTransactions,
	section: (connection: RedisConnection) => Promise<T>,
): Promise<T> {
	for (let retries = 0; ; retries += 1) {
		try {
			return await transactions.runSweepWork(section);
		} catch (cause) {
			if (!(cause instanceof WatchError) || retries === ABORTS_RETRIED)
				throw cause;
		}
	}
}
