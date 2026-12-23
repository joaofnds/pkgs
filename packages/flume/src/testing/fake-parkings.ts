import {
	SubscriptionAddress,
	subscriptionKey,
} from "../domain/subscription-address";
import { Bytes } from "../ports/codec";
import { ParkingLostError } from "../ports/parking-lost-error";
import { ParkedEntry, ParkingPage } from "../ports/parking-store";
import { UnlistedPositionError } from "../ports/unlisted-position-error";

type SubscriptionIdentity = Pick<
	SubscriptionAddress,
	"topic" | "namespace" | "name"
>;

export interface Park {
	readonly delivery: string;
	readonly parkedAtMs: number;
}

interface ParkedFrame {
	readonly position: number;
	readonly frame: Bytes;
	readonly parkedAtMs: number;
}

export class FakeParkings {
	private readonly refusals = new Map<string, { readonly error: unknown }>();
	private readonly lost = new Set<string>();
	private readonly deliveries = new Map<string, Set<string>>();
	private readonly parked = new Map<string, readonly ParkedFrame[]>();
	private nextPosition = 0;

	reset(): void {
		this.refusals.clear();
		this.lost.clear();
		this.deliveries.clear();
		this.parked.clear();
		this.nextPosition = 0;
	}

	park(
		subscription: SubscriptionAddress,
		frame: Bytes,
		{ delivery, parkedAtMs }: Park,
	): void {
		this.admit(subscription);

		const key = subscription.key();
		const deliveries = this.deliveries.get(key) ?? new Set<string>();
		if (deliveries.has(delivery)) return;

		this.deliveries.set(key, deliveries.add(delivery));
		this.append(subscription, frame, parkedAtMs);
	}

	record(subscription: SubscriptionAddress, frame: Bytes): void {
		this.admit(subscription);
		this.append(subscription, frame, Infinity);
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

		this.deliveries.delete(key);
		this.parked.delete(key);
	}

	frames(subscription: SubscriptionIdentity): readonly Bytes[] {
		return this.framesOf(subscription).map(({ frame }) => frame);
	}

	entries(
		subscription: SubscriptionIdentity,
		{ after, limit }: ParkingPage,
	): readonly ParkedEntry[] {
		const last = after === undefined ? -1 : listedPosition(after);

		return this.framesOf(subscription)
			.filter(({ position }) => position > last)
			.slice(0, limit)
			.map(({ position, frame }) => ({
				kind: "frame",
				position: String(position),
				frame,
			}));
	}

	remove(subscription: SubscriptionIdentity, { position }: ParkedEntry): void {
		this.keep(subscription, (parked) => String(parked.position) !== position);
	}

	expire(subscription: SubscriptionIdentity, cutoffServerMs: number): number {
		const before = this.framesOf(subscription).length;

		this.keep(subscription, ({ parkedAtMs }) => parkedAtMs >= cutoffServerMs);

		return before - this.framesOf(subscription).length;
	}

	private admit(subscription: SubscriptionAddress): void {
		const key = subscription.key();
		if (this.lost.has(key)) throw new ParkingLostError();

		const refusal = this.refusals.get(key);
		if (refusal) throw refusal.error;
	}

	private append(
		subscription: SubscriptionIdentity,
		frame: Bytes,
		parkedAtMs: number,
	): void {
		this.parked.set(subscriptionKey(subscription), [
			...this.framesOf(subscription),
			{ position: this.nextPosition, frame, parkedAtMs },
		]);
		this.nextPosition += 1;
	}

	private keep(
		subscription: SubscriptionIdentity,
		kept: (parked: ParkedFrame) => boolean,
	): void {
		this.parked.set(
			subscriptionKey(subscription),
			this.framesOf(subscription).filter(kept),
		);
	}

	private framesOf(subscription: SubscriptionIdentity): readonly ParkedFrame[] {
		return this.parked.get(subscriptionKey(subscription)) ?? [];
	}
}

function listedPosition(position: string): number {
	const listed = Number(position);
	if (!/^(0|[1-9][0-9]*)$/.test(position) || !Number.isSafeInteger(listed))
		throw new UnlistedPositionError(position);

	return listed;
}
