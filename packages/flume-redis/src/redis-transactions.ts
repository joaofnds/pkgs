import { RedisConnection } from "./redis-connection";

/**
 * Runs `WATCH` sections on the transaction connection one at a time. Redis
 * keeps a `WATCH` per connection, and any section's `EXEC` or `UNWATCH`
 * clears every key the connection watches.
 */
export class RedisTransactions {
	private tail: Promise<unknown> = Promise.resolve();

	constructor(private readonly connection: RedisConnection) {}

	run<T>(section: (connection: RedisConnection) => Promise<T>): Promise<T> {
		const result = this.tail.then(() => this.isolated(section));
		this.tail = result.catch(() => {});
		return result;
	}

	private async isolated<T>(
		section: (connection: RedisConnection) => Promise<T>,
	): Promise<T> {
		try {
			return await section(this.connection);
		} finally {
			await this.connection.unwatch().catch(() => {});
		}
	}
}
