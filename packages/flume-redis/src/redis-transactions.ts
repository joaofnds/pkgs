import { RedisConnection } from "./redis-connection";

/** What the queue reads of the connection its sections run on. */
export interface WatchingConnection {
	readonly isReady: boolean;
	unwatch(): Promise<unknown>;
}

type Start = () => Promise<void>;

/**
 * Runs `WATCH` sections on the transaction connection one at a time. Redis
 * keeps a `WATCH` per connection, and any section's `EXEC` or `UNWATCH`
 * clears every key the connection watches. Queued sweep work starts only
 * once no other section is queued, so a park or a record write waits at most
 * for the section in progress.
 */
export class RedisTransactions<C extends WatchingConnection = RedisConnection> {
	private readonly queued: Start[] = [];
	private readonly queuedSweepWork: Start[] = [];
	private draining = false;

	constructor(private readonly connection: C) {}

	get isReady(): boolean {
		return this.connection.isReady;
	}

	/**
	 * A `waitLimit` that aborts before the section starts rejects the call
	 * with its reason, and the section never runs. Once started, a section
	 * runs to its end and its own outcome is the call's.
	 */
	run<T>(
		section: (connection: C) => Promise<T>,
		waitLimit?: AbortSignal,
	): Promise<T> {
		return this.enqueue(this.queued, section, waitLimit);
	}

	/** Runs a section of the retention sweep after every section `run` queued, whenever it was queued. */
	runSweepWork<T>(section: (connection: C) => Promise<T>): Promise<T> {
		return this.enqueue(this.queuedSweepWork, section);
	}

	private enqueue<T>(
		queue: Start[],
		section: (connection: C) => Promise<T>,
		waitLimit?: AbortSignal,
	): Promise<T> {
		if (waitLimit?.aborted) return Promise.reject(waitLimit.reason);

		const outcome = Promise.withResolvers<T>();
		const abandon = () => {
			queue.splice(queue.indexOf(start), 1);
			outcome.reject(waitLimit?.reason);
		};
		const start = async () => {
			waitLimit?.removeEventListener("abort", abandon);
			try {
				outcome.resolve(await this.isolated(section));
			} catch (cause) {
				outcome.reject(cause);
			}
		};

		waitLimit?.addEventListener("abort", abandon, { once: true });
		queue.push(start);
		void this.drain();
		return outcome.promise;
	}

	private async drain(): Promise<void> {
		if (this.draining) return;

		this.draining = true;
		for (let start = this.next(); start !== undefined; start = this.next())
			await start();
		this.draining = false;
	}

	private next(): Start | undefined {
		return this.queued.shift() ?? this.queuedSweepWork.shift();
	}

	private async isolated<T>(
		section: (connection: C) => Promise<T>,
	): Promise<T> {
		try {
			return await section(this.connection);
		} finally {
			await this.connection.unwatch().catch(() => {});
		}
	}
}
