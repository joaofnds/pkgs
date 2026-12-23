import {
	Clock,
	CountBound,
	DeliveredMessage,
	Event,
	Flume,
	Random,
	RunningConsumer,
	SubscriptionTarget,
} from "@joaofnds/flume";
import { consume } from "@joaofnds/flume/testing";
import { CollectingHandler } from "./collecting-handler";
import { Collector } from "./collector";
import { BrokerResources } from "./drivers/broker-resources";
import {
	CaseInstances,
	InstanceOptions,
	LosingInstance,
} from "./drivers/case-instances";
import { CaseNames, SubscriptionOptions } from "./drivers/case-names";
import { DirectBrokers } from "./drivers/direct-brokers";
import { Holds } from "./drivers/holds";
import { ParkingControl } from "./drivers/parking-control";
import { RecordEntries } from "./drivers/record-entries";
import { rejections } from "./drivers/rejections";
import { BrokerServer } from "./profile";
import { ConditionWait } from "./wait";

export interface ContractFixtureOptions {
	readonly server: BrokerServer;
	readonly wait: ConditionWait;
	readonly clock: Clock;
	readonly random: Random;
	readonly retryLatenessMs: number;
	readonly gapCountBound: CountBound;
}

export class ContractFixture {
	readonly topic: string;
	readonly clock: Clock;
	readonly retryLatenessMs: number;
	readonly gapCountBound: CountBound;
	readonly resources: BrokerResources;
	readonly records: RecordEntries;
	readonly parking: ParkingControl;
	readonly holds: Holds;
	private readonly names: CaseNames;
	private readonly instances: CaseInstances;
	private readonly direct: DirectBrokers;
	private readonly wait: ConditionWait;
	private readonly consumers: RunningConsumer[] = [];

	constructor({
		server,
		wait,
		clock,
		random,
		retryLatenessMs,
		gapCountBound,
	}: ContractFixtureOptions) {
		this.topic = `tck.${random.id()}`;
		this.clock = clock;
		this.retryLatenessMs = retryLatenessMs;
		this.gapCountBound = gapCountBound;
		this.wait = wait;
		this.names = new CaseNames(this.topic);
		this.instances = new CaseInstances({
			server,
			names: this.names,
			clock,
			random,
		});
		this.direct = new DirectBrokers({ server, wait, clock, random });
		this.resources = new BrokerResources({
			server,
			direct: this.direct,
			names: this.names,
			wait,
			random,
		});
		this.records = new RecordEntries(this.direct, this.names);
		this.parking = new ParkingControl(server, this.direct, this.names, wait);
		this.holds = new Holds(wait);
	}

	subscription(name: string): SubscriptionTarget {
		return { topic: this.topic, subscription: name };
	}

	instance(options: InstanceOptions = {}): Flume {
		return this.instances.connected(options);
	}

	instanceRefusingAcknowledgements(
		options: InstanceOptions = {},
	): Promise<Flume> {
		return this.instances.refusingAcknowledgements(options);
	}

	instanceLosingADelivery(
		name: string,
		options: InstanceOptions = {},
	): Promise<LosingInstance> {
		return this.instances.losingADelivery(name, options);
	}

	handler(
		react: (event: Event) => Promise<void> = async () => {},
	): CollectingHandler {
		return new CollectingHandler(this.collector(), react);
	}

	collector<T>(): Collector<T> {
		return new Collector<T>(this.wait);
	}

	async consume(
		name: string,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		options?: SubscriptionOptions,
	): Promise<RunningConsumer> {
		await this.resources.createUnrecorded(name, options);

		const consumer = await consume(
			await this.direct.broker(),
			this.names.subscription(name, options),
			deliver,
		);

		this.consumers.push(consumer);

		return consumer;
	}

	until(
		condition: string,
		met: () => boolean,
		options?: { readonly afterMs?: number },
	): Promise<void> {
		return this.wait.until(condition, met, options);
	}

	poll(
		condition: string,
		met: () => boolean | Promise<boolean>,
		options?: { readonly afterMs?: number },
	): Promise<void> {
		return this.wait.poll(condition, met, options);
	}

	async close(): Promise<void> {
		this.holds.release();

		const allows = await this.parking.allowWrites();
		const [stops, ends] = await Promise.all([
			this.instances.stop(),
			Promise.allSettled(this.consumers.map((consumer) => consumer.stop())),
		]);
		const closes = await this.direct.close();
		const failures = rejections([...allows, ...stops, ...ends, ...closes]);

		if (failures.length > 0)
			throw new AggregateError(failures, "the contract fixture did not stop");
	}
}
