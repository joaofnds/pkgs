import { RedisConnection } from "./redis-connection";
import { WatchingConnection } from "./watching-connection";

type Start = () => Promise<void>;

/** Redis keeps a `WATCH` per connection, so sections run one at a time and each starts by clearing what an earlier one left. The driver also remembers a watch across a lost connection, and would refuse the next section's `EXEC` as a conflict. */
export class RedisTransactions<C extends WatchingConnection = RedisConnection> {
	private readonly queuedAheadOfSweepWork: Start[] = [];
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
		return this.enqueue(this.queuedAheadOfSweepWork, section, waitLimit);
	}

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
		return this.queuedAheadOfSweepWork.shift() ?? this.queuedSweepWork.shift();
	}

	private async isolated<T>(
		section: (connection: C) => Promise<T>,
	): Promise<T> {
		await this.connection.unwatch();
		return section(this.connection);
	}
}
