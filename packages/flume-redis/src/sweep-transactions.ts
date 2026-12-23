import { RedisConnection } from "./redis-connection";

export interface SweepTransactions {
	runSweepWork<T>(
		section: (connection: RedisConnection) => Promise<T>,
	): Promise<T>;
}
