import { GuardedProbe } from "../application/guarded-probe";
import { ServerClock } from "../application/server-clock";
import { WorkerOptions } from "../application/worker";
import { JsonCodec, type Probe, Subscription } from "../index";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { DeclaredWorker } from "./declared-worker";

export type ObservedWorkerOptions = Omit<WorkerOptions, "probe"> & {
	readonly probe: Probe;
};

export class RunningWorkers {
	private readonly workers: DeclaredWorker[] = [];

	constructor(private readonly defaults: ObservedWorkerOptions) {}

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

	create(options: Partial<ObservedWorkerOptions> = {}): DeclaredWorker {
		const { probe, ...rest } = { ...this.defaults, ...options };
		const worker = new DeclaredWorker({
			...rest,
			probe: new GuardedProbe(probe),
		});

		this.workers.push(worker);

		return worker;
	}

	async running(
		sub: Subscription,
		options: Partial<ObservedWorkerOptions> = {},
	): Promise<DeclaredWorker> {
		const worker = this.create(options);

		worker.register(sub);
		await worker.startDeclared();

		return worker;
	}

	async stopping(
		sub: Subscription,
		options: Partial<ObservedWorkerOptions> = {},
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
