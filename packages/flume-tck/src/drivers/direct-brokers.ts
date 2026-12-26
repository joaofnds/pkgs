import { Broker } from "@joaofnds/flume/adapter";
import { createFlumeInstance } from "@joaofnds/flume/adapter/testing";

import { BrokerServer } from "../profile";
import { ConditionWait } from "../wait";

export class DirectBrokers {
	private readonly connects: Promise<Broker>[] = [];
	private shared?: Promise<Broker>;

	constructor(
		private readonly server: BrokerServer,
		private readonly wait: ConditionWait,
	) {}

	broker(): Promise<Broker> {
		this.shared ??= this.connected();
		return this.shared;
	}

	fresh(count: number): Promise<readonly Broker[]> {
		return Promise.all(Array.from({ length: count }, () => this.connected()));
	}

	unconnected(): Broker {
		const { clock, random } = this.server;
		return this.server.broker(createFlumeInstance({ clock, random }));
	}

	async closed(): Promise<Broker> {
		const broker = await this.connected();

		await this.ended(broker);

		return broker;
	}

	async close(): Promise<PromiseSettledResult<unknown>[]> {
		const connects = await Promise.allSettled(this.connects);
		const closes = await Promise.allSettled(
			connects.flatMap((connect) =>
				connect.status === "fulfilled" ? [this.ended(connect.value)] : [],
			),
		);

		return [...connects, ...closes];
	}

	private connected(): Promise<Broker> {
		const connect = this.connect();

		this.connects.push(connect);

		return connect;
	}

	private async connect(): Promise<Broker> {
		const broker = this.unconnected();

		await this.wait.within("a direct broker connects", (signal) =>
			broker.connect(signal),
		);

		return broker;
	}

	private ended(broker: Broker): Promise<void> {
		return this.wait.within("the direct broker closes", (signal) =>
			broker.close(signal),
		);
	}
}
