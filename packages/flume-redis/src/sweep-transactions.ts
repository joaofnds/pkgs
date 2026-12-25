import { RedisConnection } from "./redis-connection";

export interface SweepTransactions {
	readonly isReady: boolean;
	runSweepWork<T>(
		section: (connection: RedisConnection) => Promise<T>,
	): Promise<T>;
}
