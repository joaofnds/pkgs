import { Clock, Random } from "@joaofnds/flume";
import { Broker, FlumeInstance } from "@joaofnds/flume/adapter";
import { createFlumeInstance } from "@joaofnds/flume/adapter/testing";

import { natsBroker } from "../../src/index";
import { NatsBrokerOptions } from "../../src/nats-broker-options";
import { brokerUrl } from "../broker-url";

const unbounded = new AbortController().signal;

export interface BrokerSettings extends Partial<NatsBrokerOptions> {
	readonly instance?: FlumeInstance;
	readonly clock?: Clock;
	readonly random?: Random;
}

export class OpenedBrokers implements AsyncDisposable {
	private readonly opened: Broker[] = [];

	constructor(
		private readonly sources: {
			readonly clock: Clock;
			readonly random: Random;
		},
	) {}

	create({
		clock = this.sources.clock,
		random = this.sources.random,
		instance = createFlumeInstance({ clock, random }),
		...options
	}: BrokerSettings = {}): Broker {
		const broker = natsBroker({
			servers: [brokerUrl()],
			replicas: 1,
			...options,
		})(instance);

		this.opened.push(broker);

		return broker;
	}

	async connect(settings?: BrokerSettings): Promise<Broker> {
		const broker = this.create(settings);

		await broker.connect(unbounded);

		return broker;
	}

	async close(): Promise<void> {
		await Promise.all(
			this.opened.splice(0).map((broker) => broker.close(unbounded)),
		);
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.close();
	}
}
