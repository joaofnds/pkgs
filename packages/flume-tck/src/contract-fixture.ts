import { setTimeout as sleep } from "node:timers/promises";
import {
	Broker,
	DeliveredMessage,
	DeliveryMode,
	Flume,
	JsonCodec,
	RetryPolicy,
	RunningConsumer,
	StartFrom,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import type {
	BrokerContractOptions,
	MakeBrokerOptions,
} from "./broker-contract";
import { Collector } from "./collector";
import { waitFor } from "./wait";

export const encode = (text: string): Uint8Array =>
	new TextEncoder().encode(text);

export class ContractFixture<B extends Broker> {
	readonly namespace: string;
	private readonly brokers: B[] = [];
	private readonly flumes: Flume[] = [];
	private readonly consumers = new Map<
		RunningConsumer,
		Promise<void> | undefined
	>();
	private generation = 0;

	constructor(readonly options: BrokerContractOptions<B>) {
		this.namespace = options.namespace ?? "tck";
	}

	async broker(overrides?: MakeBrokerOptions): Promise<B> {
		const generation = this.generation;
		const created = await this.options.makeBroker(overrides);
		if (this.generation !== generation) {
			await cleanup("late broker close", () =>
				this.options.closeBroker(created),
			);
			throw new Error("broker completed after fixture closed");
		}
		this.brokers.push(created);
		return created;
	}

	flume(broker: B): Flume {
		const generation = this.generation;
		const flume = new Flume({
			namespace: this.namespace,
			broker: {
				publish: (topic, body) => broker.publish(topic, body),
				consume: (sub, deliver) =>
					this.trackConsumer(broker, sub, deliver, generation),
			},
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe: new FakeProbe(),
		});
		this.flumes.push(flume);
		return flume;
	}

	async consume(
		broker: B,
		topic: Topic,
		name: string,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		options: { delivery?: DeliveryMode; startFrom?: StartFrom } = {},
	): Promise<RunningConsumer> {
		const subscription = new Subscription({
			topic,
			name,
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: 3 }),
			delivery: options.delivery ?? DeliveryMode.Competing,
			startFrom: options.startFrom,
		});

		return this.trackConsumer(broker, subscription, deliver, this.generation);
	}

	private async trackConsumer(
		broker: B,
		subscription: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		generation: number,
	): Promise<RunningConsumer> {
		if (this.generation !== generation) throw new Error("fixture is closed");

		const consumer = await broker.consume(subscription, deliver);
		if (this.generation !== generation) {
			await cleanup("late consumer stop", () => consumer.stop());
			throw new Error("consumer completed after fixture closed");
		}
		this.consumers.set(consumer, undefined);

		return { stop: () => this.stopConsumer(consumer) };
	}

	private stopConsumer(consumer: RunningConsumer): Promise<void> {
		if (!this.consumers.has(consumer)) return Promise.resolve();
		const existing = this.consumers.get(consumer);
		if (existing) return existing;

		const stopping = Promise.resolve().then(() => consumer.stop());
		this.consumers.set(consumer, stopping);

		return stopping;
	}

	async watchDeadLetters(
		broker: B,
		topic: string,
		name: string,
	): Promise<Collector> {
		const collector = new Collector();
		await this.consume(
			broker,
			this.parkingTopic(topic, name),
			"tck-dead-watch",
			collector.deliver,
		);
		return collector;
	}

	parkingTopic(topic: string, subscription: string): Topic {
		return new Topic(topic, {
			namespace: this.namespace,
			subscription,
			delivery: DeliveryMode.Competing,
		});
	}

	waitFor(predicate: () => boolean, message?: string): Promise<void> {
		return waitFor(predicate, {
			timeout: this.options.deliveryTimeoutMs,
			message,
		});
	}

	quiet(): Promise<void> {
		return sleep(this.options.quietWindowMs ?? 250);
	}

	async close(): Promise<void> {
		this.generation += 1;
		const brokers = this.brokers.splice(0);
		const consumers = [...this.consumers.entries()];
		this.consumers.clear();
		const stopped = await Promise.allSettled([
			...this.flumes
				.splice(0)
				.map((flume) => cleanup("Flume stop", () => flume.stop())),
			...consumers.map(([consumer, stopping]) =>
				cleanup("consumer stop", () => stopping ?? consumer.stop()),
			),
		]);
		const closed = await Promise.allSettled(
			brokers.map((broker) =>
				cleanup("broker close", () => this.options.closeBroker(broker)),
			),
		);

		const failures = [...stopped, ...closed].flatMap((result) =>
			result.status === "rejected" ? [result.reason] : [],
		);
		if (failures.length)
			throw new AggregateError(failures, "broker contract cleanup failed");
	}
}

async function cleanup(
	label: string,
	action: () => Promise<void>,
): Promise<void> {
	const timer = new AbortController();
	try {
		await Promise.race([
			action(),
			sleep(5000, undefined, { signal: timer.signal }).then(() => {
				throw new Error(`${label} exceeded the fixture cleanup deadline`);
			}),
		]);
	} finally {
		timer.abort();
	}
}
