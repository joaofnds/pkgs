import { Broker, Clock, Random } from "@joaofnds/flume";
import { createFlumeInstance } from "@joaofnds/flume/testing";
import { BrokerServer } from "../profile";
import { ConditionWait } from "../wait";

export class DirectBrokers {
	private readonly connects: Promise<Broker>[] = [];
	private shared?: Promise<Broker>;

	constructor(
		private readonly props: {
			readonly server: BrokerServer;
			readonly wait: ConditionWait;
			readonly clock: Clock;
			readonly random: Random;
		},
	) {}

	broker(): Promise<Broker> {
		this.shared ??= this.connected();

		return this.shared;
	}

	fresh(count: number): Promise<readonly Broker[]> {
		return Promise.all(Array.from({ length: count }, () => this.connected()));
	}

	async close(): Promise<PromiseSettledResult<unknown>[]> {
		const connects = await Promise.allSettled(this.connects);
		const closes = await Promise.allSettled(
			connects.flatMap((connect) =>
				connect.status === "fulfilled" ? [this.closed(connect.value)] : [],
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
		const { server, wait, clock, random } = this.props;
		const broker = server.broker(createFlumeInstance({ clock, random }));

		await wait.within("a direct broker connects", (signal) =>
			broker.connect(signal),
		);

		return broker;
	}

	private closed(broker: Broker): Promise<void> {
		return this.props.wait.within("the direct broker closes", (signal) =>
			broker.close(signal),
		);
	}
}
