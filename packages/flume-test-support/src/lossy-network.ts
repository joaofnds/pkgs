import {
	activateConsumer,
	Broker,
	BrokerAlreadyAttachedError,
	BrokerNotAttachedError,
	Bytes,
	Clock,
	ConsumerLifetime,
	DeliveredMessage,
	DeliveryMode,
	FlumeInstance,
	ParkingAddress,
	PreparedConsumer,
	SettlementUnconfirmedError,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { ForeignParkingDestinationError } from "./foreign-parking-destination-error";

interface StoredMessage {
	readonly id: string;
	readonly body: Bytes;
}

interface Registration {
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	stopped: boolean;
}

interface Group {
	readonly parking: ParkingAddress;
	readonly topic: Topic;
	readonly instanceId?: string;
	readonly registrations: Registration[];
	cursor: number;
	turn: number;
}

export class LossyNetwork {
	private readonly logs = new Map<string, StoredMessage[]>();
	private readonly groups = new Map<string, Group>();
	private seq = 0;

	constructor(private readonly clock: Clock) {}

	broker(): Broker {
		let attached: FlumeInstance | undefined;
		const requireAttached = () => {
			if (!attached) throw new BrokerNotAttachedError();

			return attached;
		};
		const prepare = async (
			sub: Subscription,
			deliver: (msg: DeliveredMessage) => Promise<void>,
		) => this.join(sub, requireAttached().id, deliver);
		return {
			lifetime: new ConsumerLifetime(),
			attach: (instance) => {
				if (attached) throw new BrokerAlreadyAttachedError(attached.id);

				attached = instance;
			},
			prepare,
			publish: async (topic, body) => {
				requireAttached();
				this.append(topic, body);
			},
			consume: async (sub, deliver) =>
				activateConsumer(await prepare(sub, deliver)),
		};
	}

	private append(topic: Topic, body: Bytes): void {
		this.store(topic, body);
		for (const group of this.groups.values()) {
			if (group.topic.equals(topic)) this.pump(group);
		}
	}

	private store(destination: Topic | ParkingAddress, body: Bytes): void {
		this.seq += 1;
		this.logOf(destination).push({
			id: String(this.seq),
			body: new Uint8Array(body),
		});
	}

	private join(
		sub: Subscription,
		instanceId: string,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): PreparedConsumer {
		const group = this.groupFor(sub, instanceId);
		const registration: Registration = { deliver, stopped: false };
		const lifetime = new ConsumerLifetime("starting");
		return {
			lifetime,
			activate: async () => {
				group.registrations.push(registration);
				lifetime.resume();
				this.pump(group);
			},
			stop: async () => {
				registration.stopped = true;
				lifetime.stop();
			},
		};
	}

	private groupFor(sub: Subscription, instanceId: string): Group {
		const targetInstance =
			sub.delivery === DeliveryMode.Broadcast ? instanceId : undefined;
		const key = JSON.stringify([sub.key(), targetInstance]);
		const existing = this.groups.get(key);
		if (existing) return existing;

		const cursor = this.logOf(sub.topic).length;
		const created: Group = {
			topic: sub.topic,
			parking: sub.parkingAddress(targetInstance),
			instanceId: targetInstance,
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
			instanceId: group.instanceId,
			park: async (destination, frame) => {
				if (registration.stopped) throw new SettlementUnconfirmedError();
				if (!group.parking.equals(destination))
					throw new ForeignParkingDestinationError(destination.topic.name);

				this.store(destination, frame);
			},
			ack: async () => {
				if (registration.stopped) throw new SettlementUnconfirmedError();
			},
			nack: async () => {
				if (registration.stopped) throw new SettlementUnconfirmedError();
				const [next] = group.registrations.filter((r) => !r.stopped);
				if (next) this.send(next, group, message, deliveryCount + 1);
			},
		};
		this.clock.after(0, () => {
			if (registration.stopped) return;
			registration.deliver(delivered).catch(() => {});
		});
	}

	private logOf(destination: Topic | ParkingAddress): StoredMessage[] {
		const key = destination.key();
		const existing = this.logs.get(key);
		if (existing) return existing;

		const created: StoredMessage[] = [];
		this.logs.set(key, created);
		return created;
	}
}
