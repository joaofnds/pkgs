/** What the pool reads of a connection it lends. */
export interface PooledConnection {
	readonly isReady: boolean;
	unwatch(): Promise<unknown>;
}

/**
 * Lends each deduplicated emit a connection of its own, in the order the
 * emits asked, since Redis keeps a `WATCH` per connection and any `EXEC` or
 * `UNWATCH` on it clears every key it watches. A ready connection is lent
 * ahead of one that is reconnecting, so one dropped socket does not refuse
 * every emit while the others are idle.
 */
export class RedisDeduplicationPool<C extends PooledConnection> {
	private readonly idle: C[];
	private readonly waiting: ((connection: C) => void)[] = [];

	constructor(connections: readonly C[]) {
		this.idle = [...connections];
	}

	async run<T>(section: (connection: C) => Promise<T>): Promise<T> {
		const connection = await this.take();
		try {
			return await section(connection);
		} catch (cause) {
			await connection.unwatch().catch(() => {});
			throw cause;
		} finally {
			this.give(connection);
		}
	}

	private take(): Promise<C> {
		const ready = this.idle.findLastIndex((connection) => connection.isReady);
		const index = ready === -1 ? this.idle.length - 1 : ready;
		if (index !== -1) return Promise.resolve(this.idle.splice(index, 1)[0]);

		const lent = Promise.withResolvers<C>();
		this.waiting.push(lent.resolve);
		return lent.promise;
	}

	private give(connection: C): void {
		const next = this.waiting.shift();
		if (next === undefined) this.idle.push(connection);
		else next(connection);
	}
}
