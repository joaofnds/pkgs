import { Clock, Flume, Probe, Random } from "@joaofnds/flume";
import { FakeProbe, RecordingHandler } from "@joaofnds/flume/testing";

import { redisBroker } from "../../src/redis-broker";
import { RedisBrokerOptions } from "../../src/redis-broker-options";
import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { brokerUrl } from "../broker-url";

export interface InstanceSetup {
	readonly probe?: Probe;
	readonly clock?: Clock;
	readonly random?: Random;
	readonly publishDeadlineMs?: number;
}

export class BillingInstances implements AsyncDisposable {
	private readonly instances: Flume[] = [];

	open(
		{
			url = brokerUrl(),
			probe: brokerProbe = new RecordingBrokerProbe(),
			...options
		}: Partial<RedisBrokerOptions> = {},
		{ probe = new FakeProbe(), ...setup }: InstanceSetup = {},
	): Flume {
		const flume = new Flume({
			namespace: "billing",
			broker: redisBroker({ url, probe: brokerProbe, ...options }),
			probe,
			...setup,
		});

		this.instances.push(flume);

		return flume;
	}

	onTopic(
		topic: string,
		broker?: Partial<RedisBrokerOptions>,
		setup?: InstanceSetup,
	): Flume {
		const flume = this.open(broker, setup);

		flume.topic(topic);

		return flume;
	}

	charging(
		topic: string,
		broker?: Partial<RedisBrokerOptions>,
		setup?: InstanceSetup,
	): Flume {
		const flume = this.onTopic(topic, broker, setup);

		flume.on({ topic, subscription: "charge" }, new RecordingHandler());

		return flume;
	}

	async declare(
		topic: string,
		subscriptions: readonly string[],
	): Promise<void> {
		const deploy = this.onTopic(topic);

		for (const name of subscriptions) {
			deploy.on({ topic, subscription: name }, new RecordingHandler());
		}

		await deploy.declare();
	}

	async operator(
		broker?: Partial<RedisBrokerOptions>,
		setup?: InstanceSetup,
	): Promise<Flume> {
		const flume = this.open(broker, setup);

		await flume.start();

		return flume;
	}

	async stop(): Promise<void> {
		await Promise.all(this.instances.splice(0).map((flume) => flume.stop()));
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.stop();
	}
}
