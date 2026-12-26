import {
	BeforeApplicationShutdown,
	Injectable,
	Logger,
	OnApplicationShutdown,
	OnModuleInit,
} from "@nestjs/common";
import {
	EventEmitter2,
	EventEmitterReadinessWatcher,
} from "@nestjs/event-emitter";
import { Job, Queue, Worker } from "bullmq";

import { BeeConfig } from "./config";
import { registry } from "./decorator";
import { BackgroundJob } from "./types";

type Enqueuer = (payload: unknown) => Promise<unknown>;

@Injectable()
export class BeeService
	implements OnModuleInit, BeforeApplicationShutdown, OnApplicationShutdown
{
	private readonly logger = new Logger(BeeService.name);
	private readonly queues = new Map<string, Queue<BackgroundJob>>();
	private readonly workers: Worker<BackgroundJob>[] = [];
	private readonly enqueuers = new Map<string, Enqueuer>();

	constructor(
		private readonly config: BeeConfig,
		private readonly eventEmitter: EventEmitter2,
		private readonly handlers: EventEmitterReadinessWatcher,
	) {}

	onModuleInit() {
		for (const event of registry.events()) {
			const queue = this.openQueue(event);

			if (this.config.enableListeners) this.enqueueOn(event, queue);
			if (this.config.enableWorkers) this.startWorker(event);
		}
	}

	async beforeApplicationShutdown() {
		await Promise.all(this.workers.map((worker) => worker.close()));
	}

	async onApplicationShutdown() {
		for (const [event, enqueue] of this.enqueuers) {
			this.eventEmitter.off(event, enqueue);
		}

		await Promise.all(this.getQueues().map((queue) => queue.close()));
	}

	getQueue(event: string) {
		const queue = this.queues.get(event);
		if (!queue) throw new Error(`Queue for event ${event} not found`);

		return queue;
	}

	getQueues() {
		return this.queues.values().toArray();
	}

	private openQueue(event: string) {
		const queue = new Queue<BackgroundJob>(event, {
			connection: this.config.redisOptions,
		});

		queue.on("error", (error) =>
			this.logger.error(`the queue of ${event} failed`, error),
		);
		this.queues.set(event, queue);

		return queue;
	}

	private enqueueOn(event: string, queue: Queue<BackgroundJob>) {
		const listeners = registry.eventListeners(event);

		const enqueue = (payload: unknown) => {
			const stored = queue.addBulk(
				listeners.map((listener) => ({
					name: listener.target,
					data: { targetedEvent: listener.targetedEvent, payload },
					opts: { ...this.config.defaultJobOptions, ...listener.options.job },
				})),
			);
			stored.catch((error) =>
				this.logger.error(`failed to store the jobs of ${event}`, error),
			);

			return stored;
		};

		this.eventEmitter.on(event, enqueue);
		this.enqueuers.set(event, enqueue);
	}

	private startWorker(event: string) {
		const worker = new Worker<BackgroundJob>(event, (job) => this.run(job), {
			...this.config.eventWorkerOptions.get(event),
			connection: this.config.redisOptions,
		});

		worker.on("error", (error) =>
			this.logger.error(`the worker of ${event} failed`, error),
		);
		worker.on("failed", (job, error) =>
			this.logger.error(
				`${job?.name} failed on attempt ${job?.attemptsMade}`,
				error,
			),
		);
		this.workers.push(worker);
	}

	private async run({ name, data }: Job<BackgroundJob>) {
		await this.handlers.waitUntilReady();

		if (this.eventEmitter.listenerCount(data.targetedEvent) === 0) {
			throw new Error(
				`${name} listens to no event here, so add its class to the providers of a module`,
			);
		}

		return this.eventEmitter.emitAsync(data.targetedEvent, data.payload);
	}
}
