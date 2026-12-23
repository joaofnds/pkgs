import { ServerClock } from "../application/server-clock";
import { Worker, WorkerOptions } from "../application/worker";
import { JsonCodec, type Probe, Subscription } from "../index";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";

export class RunningWorkers {
	private readonly workers: Worker[] = [];

	constructor(private readonly defaults: WorkerOptions) {}

	static over(
		broker: FakeBroker,
		{ clock, probe }: { readonly clock: FakeClock; readonly probe: Probe },
	): RunningWorkers {
		return new RunningWorkers({
			consumer: broker,
			codec: new JsonCodec(),
			clock,
			serverClock: new ServerClock(broker.topology, clock),
			random: new FakeRandom(),
			probe,
			lost: () => {},
		});
	}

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

	async stopping(
		sub: Subscription,
		options: Partial<WorkerOptions> = {},
	): Promise<void> {
		const worker = await this.running(sub, options);

		void worker.stop(new AbortController().signal);
	}

	async stop(): Promise<void> {
		await Promise.allSettled(
			this.workers.map((worker) => worker.stop(AbortSignal.abort())),
		);
	}
}
