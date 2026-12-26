import { FlumeInstance } from "@joaofnds/flume/adapter";

import { RedisConnection } from "./redis-connection";
import { untilCommitted } from "./until-committed";
import { WatchingConnection } from "./watching-connection";

type Start = () => Promise<void>;

export class RedisTransactions<C extends WatchingConnection = RedisConnection> {
	private readonly queuedAheadOfSweepWork: Start[] = [];
	private readonly queuedSweepWork: Start[] = [];
	private draining = false;

	constructor(
		private readonly connection: C,
		private readonly instance: Pick<FlumeInstance, "clock" | "random">,
	) {}

	get isReady(): boolean {
		return this.connection.isReady;
	}

	run<T>(
		section: (connection: C) => Promise<T>,
		waitLimit?: AbortSignal,
	): Promise<T> {
		return this.committed(
			() => this.enqueue(this.queuedAheadOfSweepWork, section, waitLimit),
			waitLimit ? [waitLimit] : [],
		);
	}

	runSweepWork<T>(section: (connection: C) => Promise<T>): Promise<T> {
		return this.committed(
			() => this.enqueue(this.queuedSweepWork, section),
			[],
		);
	}

	private committed<T>(
		attempt: () => Promise<T>,
		signals: readonly AbortSignal[],
	): Promise<T> {
		const { clock, random } = this.instance;
		return untilCommitted(attempt, { clock, random, signals });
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

		for (
			let start = this.maybeNextStart();
			start !== undefined;
			start = this.maybeNextStart()
		) {
			await start();
		}

		this.draining = false;
	}

	private maybeNextStart(): Start | undefined {
		return this.queuedAheadOfSweepWork.shift() ?? this.queuedSweepWork.shift();
	}

	private async isolated<T>(
		section: (connection: C) => Promise<T>,
	): Promise<T> {
		// A watch left by an earlier section, or kept by the driver over a lost
		// connection, would abort this one.
		await this.connection.unwatch();
		return section(this.connection);
	}
}
