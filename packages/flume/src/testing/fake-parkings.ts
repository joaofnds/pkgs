import { ParkingAddress } from "../domain/parking-address";
import {
	SubscriptionAddress,
	subscriptionKey,
} from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import { ParkingLostError } from "../ports/parking-lost-error";
import {
	ParkedEntry,
	ParkingPage,
	unlistedPosition,
} from "../ports/parking-store";
import { PublishedMessage } from "./published-message";

type SubscriptionIdentity = Pick<
	SubscriptionAddress,
	"topic" | "namespace" | "name"
>;

export interface Park {
	readonly delivery: string;
	readonly parkedAtMs: number;
}

/** The parkings a fake server holds, each message at its index among everything the server had published to it. */
export class FakeParkings {
	private readonly refusals = new Map<string, { readonly error: unknown }>();
	private readonly lost = new Set<string>();
	private readonly parkedDeliveries = new Map<string, Set<string>>();
	private readonly starts = new Map<string, number>();
	private readonly parkedAt = new Map<number, number>();
	private readonly removed = new Set<number>();

	constructor(private readonly published: PublishedMessage[]) {}

	/** Stores the dead letter of `delivery` once: a park of a delivery the parking already holds stores nothing, as a broker that deduplicates parks by message ID does. */
	park(
		destination: ParkingAddress,
		frame: Bytes,
		{ delivery, parkedAtMs }: Park,
	): void {
		this.admit(destination);
		const key = parkingKey(destination);
		const parked = this.parkedDeliveries.get(key) ?? new Set<string>();
		if (parked.has(delivery)) return;

		parked.add(delivery);
		this.parkedDeliveries.set(key, parked);
		this.parkedAt.set(this.published.length, parkedAtMs);
		this.published.push(new PublishedMessage(destination, frame));
	}

	/** Refuses a write to a parking that is lost, or whose writes a test refuses. */
	admit(destination: ParkingAddress): void {
		const key = parkingKey(destination);
		if (this.lost.has(key)) throw new ParkingLostError();

		const refusal = this.refusals.get(key);
		if (refusal) throw refusal.error;
	}

	refuseWith(subscription: SubscriptionIdentity, error: unknown): () => void {
		const key = subscriptionKey(subscription);
		const refusal = { error };

		this.refusals.set(key, refusal);

		return () => {
			if (this.refusals.get(key) === refusal) this.refusals.delete(key);
		};
	}

	/** Deletes what the parking holds, and leaves it lost until `restore`. */
	lose(subscription: SubscriptionIdentity): void {
		this.lost.add(subscriptionKey(subscription));
		this.empty(subscription);
	}

	restore(subscription: SubscriptionIdentity): void {
		this.lost.delete(subscriptionKey(subscription));
	}

	isLost(subscription: SubscriptionIdentity): boolean {
		return this.lost.has(subscriptionKey(subscription));
	}

	empty(subscription: SubscriptionIdentity): void {
		const key = subscriptionKey(subscription);

		this.parkedDeliveries.delete(key);
		this.starts.set(key, this.published.length);
	}

	entries(
		subscription: SubscriptionIdentity,
		page: ParkingPage,
	): readonly ParkedEntry[] {
		const after = page.after === undefined ? -1 : publishedIndex(page.after);
		const start = this.starts.get(subscriptionKey(subscription)) ?? 0;
		const entries: ParkedEntry[] = [];

		for (const [index, { destination, body }] of this.published.entries()) {
			if (index <= after || index < start) continue;

			if (this.removed.has(index)) continue;

			if (!parksFor(destination, subscription)) continue;

			entries.push({ kind: "frame", position: String(index), frame: body });
			if (entries.length === page.limit) break;
		}

		return entries;
	}

	count(subscription: SubscriptionIdentity): number {
		return this.entries(subscription, { limit: Infinity }).length;
	}

	remove(entry: ParkedEntry): void {
		this.removed.add(Number(entry.position));
	}

	/** Removes the subscription's messages parked before the cutoff, and returns how many it removed. */
	expire(subscription: SubscriptionIdentity, cutoffMs: number): number {
		const expired = this.entries(subscription, { limit: Infinity }).filter(
			({ position }) =>
				(this.parkedAt.get(Number(position)) ?? cutoffMs) < cutoffMs,
		);

		for (const entry of expired) this.remove(entry);

		return expired.length;
	}
}

function publishedIndex(position: string): number {
	const index = Number(position);
	if (!/^(0|[1-9][0-9]*)$/.test(position) || !Number.isSafeInteger(index))
		throw unlistedPosition();

	return index;
}

function parksFor(
	destination: Topic | ParkingAddress,
	subscription: SubscriptionIdentity,
): boolean {
	return (
		destination instanceof ParkingAddress &&
		destination.topic.equals(subscription.topic) &&
		destination.namespace === subscription.namespace &&
		destination.subscription === subscription.name
	);
}

function parkingKey(destination: ParkingAddress): string {
	return subscriptionKey({
		topic: destination.topic,
		namespace: destination.namespace,
		name: destination.subscription,
	});
}
