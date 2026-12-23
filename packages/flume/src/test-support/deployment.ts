import { FlumeOptions } from "../application/flume-options";
import { Flume } from "../index";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";

type Registration = (instance: Flume) => void;

export class Deployment {
	private readonly instances: Flume[] = [];

	constructor(private readonly server: FakeServer) {}

	instance(options: Partial<FlumeOptions> = {}): Flume {
		const instance = new Flume({
			namespace: "billing",
			broker: this.server.connect,
			probe: new FakeProbe(),
			...options,
		});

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
