import { RedisConnection } from "./redis-connection";

/**
 * Lends each deduplicated emit a connection of its own, in the order the
 * emits asked, since Redis keeps a `WATCH` per connection and any `EXEC` or
 * `UNWATCH` on it clears every key it watches.
 */
export class RedisDeduplicationPool {
	private readonly idle: RedisConnection[];
	private readonly waiting: ((connection: RedisConnection) => void)[] = [];

	constructor(connections: readonly RedisConnection[]) {
		this.idle = [...connections];
	}

	async run<T>(
		section: (connection: RedisConnection) => Promise<T>,
	): Promise<T> {
		const connection = await this.take();
		try {
			return await section(connection);
		} finally {
			await connection.unwatch().catch(() => {});
			this.give(connection);
		}
	}

	private take(): Promise<RedisConnection> {
		const connection = this.idle.pop();
		if (connection !== undefined) return Promise.resolve(connection);

		const lent = Promise.withResolvers<RedisConnection>();
		this.waiting.push(lent.resolve);
		return lent.promise;
	}

	private give(connection: RedisConnection): void {
		const next = this.waiting.shift();
		if (next === undefined) this.idle.push(connection);
		else next(connection);
	}
}
