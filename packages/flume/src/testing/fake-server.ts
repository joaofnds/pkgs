import { ParkingAddress } from "../domain/parking-address";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import { FakeGroup } from "./fake-group";
import { PublishedMessage } from "./published-message";

export class FakeServer {
	readonly published: PublishedMessage[] = [];
	private readonly groups = new Map<string, FakeGroup>();
	private sequence = 0;

	constructor(readonly leaseMs = 30_000) {}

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

	publishedTo(
		destination: Topic | ParkingAddress | string,
	): PublishedMessage[] {
		const key = (
			typeof destination === "string" ? new Topic(destination) : destination
		).key();
		return this.published.filter((m) => m.destination.key() === key);
	}
}
