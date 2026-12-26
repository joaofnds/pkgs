import { Injectable } from "@nestjs/common";
import { JobsOptions, RedisOptions, WorkerOptions } from "bullmq";

export interface BeeOptions {
	readonly redisOptions: RedisOptions;
	/** Whether this process turns the events it emits into jobs. True by default. */
	readonly enableListeners?: boolean;
	/** Whether this process runs jobs. True by default. */
	readonly enableWorkers?: boolean;
	/**
	 * Applies to every job, below what its listener sets. By default a job is tried
	 * 5 times, waits from 2 seconds with each wait twice the last, and goes once it
	 * completed 7 days ago and another one completes. One that fails for good stays.
	 */
	readonly defaultJobOptions?: JobsOptions;
	/** How to work on one event's jobs, such as how many at once, by event name. */
	readonly eventWorkerOptions?: ReadonlyMap<string, EventWorkerOptions>;
}

export type EventWorkerOptions = Omit<
	WorkerOptions,
	"autorun" | "connection" | "prefix"
>;

@Injectable()
export class BeeConfig {
	readonly enableListeners: boolean;
	readonly enableWorkers: boolean;
	readonly defaultJobOptions: JobsOptions;
	readonly eventWorkerOptions: ReadonlyMap<string, EventWorkerOptions>;
	readonly redisOptions: RedisOptions;

	constructor(options: BeeOptions) {
		this.enableListeners = options.enableListeners ?? true;
		this.enableWorkers = options.enableWorkers ?? true;
		this.defaultJobOptions = {
			attempts: 5,
			backoff: { type: "exponential", delay: 2 * 1000 },
			removeOnComplete: { age: 7 * 24 * 60 * 60 },
			...options.defaultJobOptions,
		};
		this.eventWorkerOptions = new Map(options.eventWorkerOptions);
		this.redisOptions = options.redisOptions;
	}
}
