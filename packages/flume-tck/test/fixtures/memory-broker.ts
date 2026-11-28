import {
	activateConsumer,
	Broker,
	Bytes,
	ConsumerLifetime,
	DeliveredMessage,
	DeliveryMode,
	ManifestSubscription,
	PreparedConsumer,
	PublishOutcomeError,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { FakeDeliveredMessage } from "@joaofnds/flume/testing";

export type Mutation =
	| "healthy"
	| "all-to-one"
	| "later-duplicate"
	| "missing-stop"
	| "late-history"
	| "enroll-at-attach";

interface Entry {
	readonly id: string;
	readonly topic: Topic;
	readonly body: Bytes;
}

interface Consumer {
	readonly parking?: Topic;
	readonly deliver: (message: DeliveredMessage) => Promise<void>;
	readonly instanceId?: string;
	busy: boolean;
	stopped: boolean;
	stopRequested: boolean;
}

interface Group {
	readonly consumers: Consumer[];
	readonly pending: { entry: Entry; count: number }[];
}

export class MemoryBrokerNetwork {
	private readonly logs = new Map<string, Entry[]>();
	private readonly groups = new Map<string, Map<string, Group>>();
	private readonly timers = new Set<ReturnType<typeof setTimeout>>();
	private brokers = 0;
	private sequence = 0;

	constructor(private readonly mutation: Mutation) {}

	connect(instance?: string): Broker & { close(): Promise<void> } {
		this.brokers += 1;
		const owned: Consumer[] = [];
		const lifetime = new ConsumerLifetime();
		const prepare: Broker["prepare"] = async (sub, deliver) => {
			const instanceId =
				sub.delivery === DeliveryMode.Broadcast
					? (sub.instanceId ?? instance)
					: undefined;
			const consumer = {
				parking: sub.topic.parking ? undefined : sub.parkingTopic(instanceId),
				deliver,
				instanceId,
				busy: false,
				stopped: false,
				stopRequested: false,
			};
			owned.push(consumer);
			return this.prepare(instanceId, sub, consumer);
		};
		return {
			lifetime,
			publish: async (topic, body) => this.publish(topic, body),
			prepare,
			consume: async (sub, deliver) =>
				activateConsumer(await prepare(sub, deliver)),
			close: async () => {
				this.close(owned);
				lifetime.stop();
			},
		};
	}

	private publish(topic: Topic, body: Bytes): void {
		const entry = { id: String(++this.sequence), topic, body: body.slice() };
		const topicKey = topic.key();
		const log = this.logs.get(topicKey) ?? [];
		log.push(entry);
		this.logs.set(topicKey, log);
		for (const group of this.groups.get(topicKey)?.values() ?? []) {
			group.pending.push({ entry, count: 1 });
			this.pump(group);
		}
	}

	enroll(member: ManifestSubscription): void {
		if (this.mutation !== "enroll-at-attach")
			this.group(member, member.instanceId);
	}

	private group(
		sub: Pick<
			Subscription,
			"name" | "topic" | "namespace" | "delivery" | "startFrom"
		>,
		instance?: string,
	): Group {
		const topicKey = sub.topic.key();
		const groups = this.groups.get(topicKey) ?? new Map<string, Group>();
		this.groups.set(topicKey, groups);
		const key = JSON.stringify([
			sub.namespace,
			sub.name,
			sub.delivery,
			sub.delivery === DeliveryMode.Broadcast ? instance : null,
		]);
		const existing = groups.get(key);
		if (existing) return existing;

		const history =
			sub.startFrom === "beginning" ? (this.logs.get(topicKey) ?? []) : [];
		const group: Group = {
			consumers: [],
			pending: history.map((entry) => ({ entry, count: 1 })),
		};
		groups.set(key, group);
		return group;
	}

	private prepare(
		instance: string | undefined,
		sub: Subscription,
		consumer: Consumer,
	): PreparedConsumer {
		const topicKey = sub.topic.key();
		const group = this.group(sub, instance);
		if (this.mutation === "late-history" && sub.startFrom === "new") {
			for (const old of this.logs.get(topicKey) ?? [])
				this.enqueueAgain(group, old, 0, 35);
		}
		const lifetime = new ConsumerLifetime("starting");
		return {
			lifetime,
			activate: async () => {
				group.consumers.push(consumer);
				lifetime.resume();
				this.pump(group);
			},
			stop: async () => {
				consumer.stopRequested = true;
				lifetime.stop();
				consumer.stopped = this.mutation !== "missing-stop";
			},
		};
	}

	private pump(group: Group): void {
		const live = group.consumers.filter((consumer) => !consumer.stopped);
		const candidates = this.mutation === "all-to-one" ? live.slice(0, 1) : live;
		for (const consumer of candidates) {
			if (consumer.busy) continue;
			const pending = group.pending.shift();
			if (!pending) break;
			consumer.busy = true;
			void this.deliver(group, consumer, pending.entry, pending.count);
		}
	}

	private async deliver(
		group: Group,
		consumer: Consumer,
		entry: Entry,
		count: number,
	): Promise<void> {
		const message = new FakeDeliveredMessage(
			entry.topic,
			entry.id,
			entry.body,
			count,
			consumer.instanceId,
			{
				isCurrent: () => !consumer.stopRequested && !consumer.stopped,
				publish: async (destination, frame) => {
					if (!consumer.parking?.equals(destination))
						throw new PublishOutcomeError(
							"refused",
							new Error(
								"parking destination differs from the source subscription",
							),
						);
					this.publish(destination, frame);
				},
			},
		);
		// Rejection leaves the message unsettled without requesting a retry.
		await Promise.resolve()
			.then(() => consumer.deliver(message))
			.catch(() => {});
		consumer.busy = false;
		if (this.brokers === 0) return;

		const needsRetry = !message.acked;
		const ackedDuplicate =
			message.acked && count === 1 && this.mutation === "later-duplicate";
		if (needsRetry || ackedDuplicate)
			this.enqueueAgain(group, entry, count, ackedDuplicate ? 35 : 15);
		this.pump(group);
	}

	private enqueueAgain(
		group: Group,
		entry: Entry,
		count: number,
		delay: number,
	): void {
		const timer = setTimeout(() => {
			this.timers.delete(timer);
			group.pending.push({ entry, count: count + 1 });
			this.pump(group);
		}, delay);
		this.timers.add(timer);
	}

	private close(owned: Consumer[]): void {
		for (const consumer of owned) consumer.stopped = true;
		this.brokers -= 1;
		if (this.brokers === 0) {
			for (const timer of this.timers) clearTimeout(timer);
			this.timers.clear();
			this.logs.clear();
			this.groups.clear();
		}
		if (owned.some((consumer) => !consumer.stopRequested)) {
			throw new Error("broker closed before every consumer was stopped");
		}
	}
}
