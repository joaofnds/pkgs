import { Broker, Random, SystemClock } from "@joaofnds/flume";
import { createFlumeInstance } from "@joaofnds/flume/testing";
import { BrokerServer } from "../profile";
import { ConditionWait } from "../wait";
import { rejections } from "./rejections";

export class DirectBrokers {
	private shared?: Promise<Broker>;

	constructor(
		private readonly server: BrokerServer,
		private readonly wait: ConditionWait,
		private readonly random: Random,
	) {}

	broker(): Promise<Broker> {
		this.shared ??= this.connected();
		return this.shared;
	}

	async withEach<T>(
		count: number,
		use: (brokers: readonly Broker[]) => Promise<T>,
	): Promise<T> {
		const brokers = await Promise.all(
			Array.from({ length: count }, () => this.connected()),
		);

		const [used] = await Promise.allSettled([use(brokers)]);
		const failures = rejections([used, ...(await this.closed(brokers))]);

		if (failures.length === 0 && used.status === "fulfilled") return used.value;

		if (failures.length === 1 && used.status === "rejected") throw used.reason;

		throw new AggregateError(failures, "the direct brokers did not finish");
	}

	async close(): Promise<PromiseSettledResult<unknown>[]> {
		const connects = await Promise.allSettled(
			this.shared === undefined ? [] : [this.shared],
		);
		const closes = await this.closed(
			connects.flatMap((connect) =>
				connect.status === "fulfilled" ? [connect.value] : [],
			),
		);

		return [...connects, ...closes];
	}

	private async connected(): Promise<Broker> {
		const broker = this.server.broker(
			createFlumeInstance({ clock: new SystemClock(), random: this.random }),
		);

		await broker.connect(new AbortController().signal);

		return broker;
	}

	private closed(
		brokers: readonly Broker[],
	): Promise<PromiseSettledResult<void>[]> {
		return Promise.allSettled(
			brokers.map((broker) =>
				this.wait.within("the direct broker closes", (signal) =>
					broker.close(signal),
				),
			),
		);
	}
}
