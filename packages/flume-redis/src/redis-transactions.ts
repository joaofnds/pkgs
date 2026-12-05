import { RedisConnection } from "./redis-connection";

/**
 * Runs `WATCH` sections on the transaction connection one at a time. Redis
 * keeps a `WATCH` per connection, and any section's `EXEC` or `UNWATCH`
 * clears every key the connection watches.
 */
export class RedisTransactions {
	private tail: Promise<unknown> = Promise.resolve();

	constructor(private readonly connection: RedisConnection) {}

	get isReady(): boolean {
		return this.connection.isReady;
	}

	/**
	 * A `waitLimit` that aborts before the section starts rejects the call
	 * with its reason, and the section never runs. Once started, a section
	 * runs to its end and its own outcome is the call's.
	 */
	run<T>(
		section: (connection: RedisConnection) => Promise<T>,
		waitLimit?: AbortSignal,
	): Promise<T> {
		let started = false;
		const result = this.tail.then(() => {
			waitLimit?.throwIfAborted();
			started = true;
			return this.isolated(section);
		});
		this.tail = result.catch(() => {});
		if (waitLimit === undefined) return result;

		return new Promise<T>((resolve, reject) => {
			const abandon = () => {
				if (!started) reject(waitLimit.reason);
			};
			waitLimit.addEventListener("abort", abandon, { once: true });
			result
				.then(resolve, reject)
				.finally(() => waitLimit.removeEventListener("abort", abandon));
		});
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
