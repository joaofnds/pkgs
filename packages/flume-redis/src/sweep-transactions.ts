import { WatchError } from "redis";
import { RedisConnection } from "./redis-connection";

const ABORTS_RETRIED = 10;

/** The transaction queue as the sweep reads it: each section runs behind every park and record write queued before it starts. */
export interface SweepTransactions {
	runSweepWork<T>(
		section: (connection: RedisConnection) => Promise<T>,
	): Promise<T>;
}

/** Runs `section` again each time a write to a key it watches aborts it, so it reads what that write changed. */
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
