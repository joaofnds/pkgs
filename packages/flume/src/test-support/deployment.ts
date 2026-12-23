import { FlumeOptions } from "../application/flume-options";
import { Flume } from "../index";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";

type Registration = (instance: Flume) => void;

const LOWEST_JITTER = 0;

export class Deployment {
	private readonly instances: Flume[] = [];
	private readonly random: FakeRandom;

	constructor(
		private readonly server: FakeServer,
		private readonly clock: FakeClock,
		jitter = LOWEST_JITTER,
	) {
		this.random = new FakeRandom(jitter);
	}

	unmanaged(options: Partial<FlumeOptions> = {}): Flume {
		return new Flume({
			namespace: "billing",
			broker: this.server.connect,
			clock: this.clock,
			random: this.random,
			probe: new FakeProbe(),
			...options,
		});
	}

	instance(options: Partial<FlumeOptions> = {}): Flume {
		const instance = this.unmanaged(options);

		this.instances.push(instance);

		return instance;
	}

	async started(
		register: Registration,
		options?: Partial<FlumeOptions>,
	): Promise<Flume> {
		const instance = this.instance(options);

		register(instance);
		await instance.start();

		return instance;
	}

	startedOwnerOf(topic: string): Promise<Flume> {
		return this.started((owner) => owner.topic(topic), { namespace: "orders" });
	}

	async startedAndStopped(register: Registration): Promise<void> {
		const instance = await this.started(register);

		await instance.stop();
	}

	async declared(
		register: Registration,
		options?: Partial<FlumeOptions>,
	): Promise<void> {
		const instance = this.instance(options);

		register(instance);
		await instance.declare();
	}

	async reconciled(
		register: Registration,
		options?: Partial<FlumeOptions>,
	): Promise<void> {
		const instance = this.instance(options);

		register(instance);
		await instance.declare({ reconcile: true });
	}

	async stop(): Promise<void> {
		await Promise.all(this.instances.map((instance) => instance.stop()));
	}
}
