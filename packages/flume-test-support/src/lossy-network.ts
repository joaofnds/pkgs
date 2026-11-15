import {
	Broker,
	Bytes,
	DeliveredMessage,
	DeliveryMode,
	RunningConsumer,
	Subscription,
	Topic,
} from "@joaofnds/flume";

interface StoredMessage {
	readonly id: string;
	readonly body: Bytes;
}

interface Registration {
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	stopped: boolean;
}

interface Group {
	readonly topic: Topic;
	readonly registrations: Registration[];
	cursor: number;
	turn: number;
}

export class LossyNetwork {
	private readonly logs = new Map<string, StoredMessage[]>();
	private readonly groups = new Map<string, Group>();
	private seq = 0;

	broker(instanceId: string): Broker {
		return {
			publish: async (topic, body) => this.append(topic, body),
			consume: async (sub, deliver) => this.join(sub, instanceId, deliver),
		};
	}

	private append(topic: Topic, body: Bytes): void {
		this.seq += 1;
		this.logOf(topic).push({
			id: String(this.seq),
			body: new Uint8Array(body),
		});
		for (const group of this.groups.values()) {
			if (group.topic.name === topic.name) this.pump(group);
		}
	}

	private join(
		sub: Subscription,
		instanceId: string,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): RunningConsumer {
		const group = this.groupFor(sub, instanceId);
		const registration: Registration = { deliver, stopped: false };
		group.registrations.push(registration);
		this.pump(group);
		return {
			stop: async () => {
				registration.stopped = true;
			},
		};
	}

	private groupFor(sub: Subscription, instanceId: string): Group {
		const name =
			sub.delivery === DeliveryMode.Broadcast
				? `${sub.name}:${instanceId}`
				: sub.name;
		const key = JSON.stringify([sub.topic.name, name]);
		const existing = this.groups.get(key);
		if (existing) return existing;

		const cursor =
			sub.startFrom === "beginning" ? 0 : this.logOf(sub.topic).length;
		const created: Group = {
			topic: sub.topic,
			registrations: [],
			cursor,
			turn: 0,
		};
		this.groups.set(key, created);
		return created;
	}

	private pump(group: Group): void {
		const log = this.logOf(group.topic);
		while (group.cursor < log.length) {
			const live = group.registrations.filter((r) => !r.stopped);
			if (live.length === 0) return;

			const registration = live[group.turn % live.length];
			group.turn += 1;
			this.send(registration, group, log[group.cursor], 1);
			group.cursor += 1;
		}
	}

	private send(
		registration: Registration,
		group: Group,
		message: StoredMessage,
		deliveryCount: number,
	): void {
		const delivered: DeliveredMessage = {
			topic: group.topic,
			id: message.id,
			body: message.body,
			deliveryCount,
			ack: async () => {},
			nack: async () => {
				const [next] = group.registrations.filter((r) => !r.stopped);
				if (next) this.send(next, group, message, deliveryCount + 1);
			},
		};
		setImmediate(() => {
			registration.deliver(delivered).catch(() => {});
		});
	}

	private logOf(topic: Topic): StoredMessage[] {
		const existing = this.logs.get(topic.name);
		if (existing) return existing;

		const created: StoredMessage[] = [];
		this.logs.set(topic.name, created);
		return created;
	}
}
