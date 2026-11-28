import { setTimeout as sleep } from "node:timers/promises";
import {
	activateConsumer,
	Broker,
	DeliveredMessage,
	DeliveryMode,
	Flume,
	JsonCodec,
	ManifestSubscription,
	ManifestSubscriptionInput,
	PreparedConsumer,
	RetryPolicy,
	RunningConsumer,
	StartFrom,
	Subscription,
	SystemClock,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import type {
	BrokerContractOptions,
	MakeBrokerOptions,
} from "./broker-contract";
import { Collector } from "./collector";
import { uniqueTopic, waitFor } from "./wait";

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
	private manifest?: TopologyManifest;

	constructor(readonly options: BrokerContractOptions<B>) {
		this.namespace = options.namespace ?? "tck";
	}

	async provision(
		topic: string,
		subscriptions: readonly ManifestSubscriptionInput[],
	): Promise<void> {
		if (this.manifest) throw new Error("fixture topology already provisioned");
		const generation = this.generation;
		const manifest = new TopologyManifest({
			generation: uniqueTopic("tck"),
			topics: [{ name: topic, subscriptions }],
		});
		await this.options.provisionTopology?.(manifest);
		if (generation !== this.generation)
			throw new Error("fixture closed during provisioning");
		this.manifest = manifest;
	}

	member(
		topic: string,
		name: string,
		instanceId?: string,
	): ManifestSubscription {
		const partition = this.requireManifest().partition(new Topic(topic));
		const member = partition.subscriptions.find(
			(entry) => entry.name === name && entry.instanceId === instanceId,
		);
		if (!member) throw new Error("unknown fixture subscription");
		return member;
	}

	async enroll(): Promise<void> {
		const manifest = this.requireManifest();
		for (const partition of manifest.topics) {
			for (const member of partition.subscriptions) {
				await this.options.provisionSubscription?.(manifest, member);
			}
		}
	}

	async deploy(
		topic: string,
		subscriptions: readonly ManifestSubscriptionInput[],
	): Promise<void> {
		await this.provision(topic, subscriptions);
		await this.enroll();
	}

	private requireManifest(): TopologyManifest {
		if (!this.manifest)
			throw new Error("provision the fixture before starting a broker");
		return this.manifest;
	}

	async broker(overrides?: Omit<MakeBrokerOptions, "manifest">): Promise<B> {
		const generation = this.generation;
		const created = await this.options.makeBroker({
			...overrides,
			manifest: this.requireManifest(),
		});
		if (this.generation !== generation) {
			await cleanup("late broker close", () =>
				this.options.closeBroker(created),
			);
			throw new Error("broker completed after fixture closed");
		}
		this.brokers.push(created);
		return created;
	}

	flume(broker: B, probe = new FakeProbe()): Flume {
		const generation = this.generation;
		const prepare: Broker["prepare"] = (sub, deliver, signal) =>
			this.prepare(broker, sub, deliver, generation, signal);
		const flume = new Flume({
			namespace: this.namespace,
			broker: {
				publishWindow: broker.publishWindow,
				publish: (topic, body, staged) => broker.publish(topic, body, staged),
				get lifetime() {
					return broker.lifetime;
				},
				prepare,
				consume: async (sub, deliver) =>
					activateConsumer(await prepare(sub, deliver)),
			},
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe,
		});
		this.flumes.push(flume);
		return flume;
	}

	async consume(
		broker: B,
		topic: Topic,
		name: string,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		options: {
			namespace?: string;
			delivery?: DeliveryMode;
			startFrom?: StartFrom;
		} = {},
	): Promise<RunningConsumer> {
		const subscription = new Subscription({
			namespace: options.namespace,
			topic,
			name,
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: 5 }),
			delivery: options.delivery ?? DeliveryMode.Competing,
			startFrom: options.startFrom,
		});

		const generation = this.generation;
		const consumer = await broker.consume(subscription, deliver);
		await this.track(consumer, generation);
		return {
			lifetime: consumer.lifetime,
			stop: () => this.stopConsumer(consumer),
		};
	}

	private async prepare(
		broker: B,
		subscription: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		generation: number,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		if (this.generation !== generation) throw new Error("fixture is closed");

		const consumer = await broker.prepare(subscription, deliver, signal);
		await this.track(consumer, generation);
		return {
			lifetime: consumer.lifetime,
			activate: () => consumer.activate(),
			stop: () => this.stopConsumer(consumer),
		};
	}

	private async track(
		consumer: RunningConsumer,
		generation: number,
	): Promise<void> {
		if (this.generation !== generation) {
			await cleanup("late consumer stop", () => consumer.stop());
			throw new Error("consumer completed after fixture closed");
		}
		this.consumers.set(consumer, undefined);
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
	): Promise<() => Promise<readonly Uint8Array[]>> {
		const parking = this.parkingTopic(topic, name);
		const manifest = this.requireManifest();
		const read = this.options.readParking;
		if (read) return () => read(manifest, parking);

		const collector = new Collector();
		await this.consume(broker, parking, "tck-dead-watch", collector.deliver);
		return async () => collector.messages.map((message) => message.body);
	}

	parkingTopic(topic: string, subscription: string): Topic {
		return new Topic(topic, {
			namespace: this.namespace,
			subscription,
			delivery: DeliveryMode.Competing,
		});
	}

	waitFor(
		predicate: () => boolean | Promise<boolean>,
		message?: string,
	): Promise<void> {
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
		this.manifest = undefined;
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
