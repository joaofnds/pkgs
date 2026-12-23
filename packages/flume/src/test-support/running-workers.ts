import { Worker, WorkerOptions } from "../application/worker";
import { Subscription } from "../index";

export class RunningWorkers {
	private readonly workers: Worker[] = [];

	constructor(private readonly defaults: WorkerOptions) {}

	create(options: Partial<WorkerOptions> = {}): Worker {
		const worker = new Worker({ ...this.defaults, ...options });

		this.workers.push(worker);

		return worker;
	}

	async running(
		sub: Subscription,
		options: Partial<WorkerOptions> = {},
	): Promise<Worker> {
		const worker = this.create(options);

		worker.register(sub);
		await worker.start();

		return worker;
	}

	async stop(): Promise<void> {
		await Promise.allSettled(
			this.workers.map((worker) => worker.stop(AbortSignal.abort())),
		);
	}
}
