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

export class FakeParkings {
	private readonly refusals = new Map<string, { readonly error: unknown }>();
	private readonly lost = new Set<string>();
	private readonly parkedDeliveries = new Map<string, Set<string>>();
	private readonly starts = new Map<string, number>();
	private readonly parkedAt = new Map<number, number>();
	private readonly removed = new Set<number>();

	constructor(private readonly published: PublishedMessage[]) {}

	/** A park of a delivery the parking already holds stores nothing, as a broker that deduplicates parks by message id does. */
	park(
		subscription: SubscriptionAddress,
		frame: Bytes,
		{ delivery, parkedAtMs }: Park,
	): void {
		this.admit(subscription);

		const key = subscription.key();
		const parked = this.parkedDeliveries.get(key) ?? new Set<string>();
		if (parked.has(delivery)) return;

		parked.add(delivery);
		this.parkedDeliveries.set(key, parked);
		this.parkedAt.set(this.published.length, parkedAtMs);
		this.published.push(new PublishedMessage(subscription, frame));
	}

	record(subscription: SubscriptionAddress, body: Bytes): void {
		this.admit(subscription);
		this.published.push(new PublishedMessage(subscription, body));
	}

	private admit(subscription: SubscriptionAddress): void {
		const key = subscription.key();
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
		const key = subscriptionKey(subscription);
		const start = this.starts.get(key) ?? 0;
		const entries: ParkedEntry[] = [];

		for (const [index, { destination, body }] of this.published.entries()) {
			if (index <= after || index < start) continue;

			if (this.removed.has(index)) continue;

			if (destination.key() !== key) continue;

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
