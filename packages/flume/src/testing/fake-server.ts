import { ParkingAddress } from "../domain/parking-address";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import { FlumeInstance } from "../ports/flume-instance";
import { FakeBroker } from "./fake-broker";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeGroup } from "./fake-group";
import { PublishedMessage } from "./published-message";

const DEFAULT_FAKE_LEASE_MS = 30_000;

export class FakeServer {
	readonly published: PublishedMessage[] = [];
	private readonly groups = new Map<string, FakeGroup>();
	private readonly brokers = new Map<string, FakeBroker>();
	private sequence = 0;

	constructor(readonly leaseMs = DEFAULT_FAKE_LEASE_MS) {}

	readonly connect = (instance: FlumeInstance): FakeBroker => {
		if (this.brokers.has(instance.id))
			throw new FakeBrokerMisuseError("instance-connected", instance.id);

		const broker = new FakeBroker(instance, this);
		this.brokers.set(instance.id, broker);
		return broker;
	};

	broker(instanceId: string): FakeBroker {
		const broker = this.brokers.get(instanceId);
		if (!broker)
			throw new FakeBrokerMisuseError("instance-not-connected", instanceId);

		return broker;
	}

	append(topic: Topic, body: Bytes): void {
		this.record(topic, body);
		this.sequence += 1;
		const entry = { id: `${this.sequence}`, body };

		for (const group of this.groups.values())
			if (group.sub.topic.equals(topic)) group.offer(entry);
	}

	record(destination: Topic | ParkingAddress, body: Bytes): void {
		this.published.push(new PublishedMessage(destination, body));
	}

	group(key: string, sub: Subscription): FakeGroup {
		const existing = this.groups.get(key);
		if (existing) return existing;

		const group = new FakeGroup(sub, this.leaseMs);
		this.groups.set(key, group);
		return group;
	}

	destroyGroup(key: string): void {
		this.groups.delete(key);
	}

	publishedTo(
		destination: Topic | ParkingAddress | string,
	): PublishedMessage[] {
		const key = (
			typeof destination === "string" ? new Topic(destination) : destination
		).key();
		return this.published.filter((m) => m.destination.key() === key);
	}
}
