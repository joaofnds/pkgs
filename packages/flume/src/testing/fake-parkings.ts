import { SubscriptionAddress } from "../domain/subscription-address";
import { Bytes } from "../ports/codec";
import { ParkingLostError } from "../ports/parking-lost-error";
import { ParkedEntry, ParkingPage } from "../ports/parking-store";
import { UnlistedPositionError } from "../ports/unlisted-position-error";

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

	park(
		subscription: SubscriptionAddress,
		frame: Bytes,
		{ delivery, parkedAtMs }: Park,
	): void {
		this.admit(subscription);

		const key = subscription.key();
		const deliveries = this.deliveriesUnder(key);
		if (deliveries.has(delivery)) return;

		this.deliveries.set(key, deliveries.add(delivery));
		this.append(subscription, frame, parkedAtMs);
	}

	record(subscription: SubscriptionAddress, frame: Bytes): void {
		this.append(subscription, frame, Infinity);
	}

	refuseWith(subscription: SubscriptionAddress, error: unknown): () => void {
		const key = subscription.key();

		this.refusals.set(key, { error });

		return () => this.refusals.delete(key);
	}

	lose(subscription: SubscriptionAddress): void {
		this.lost.add(subscription.key());
		this.empty(subscription);
	}

	restore(subscription: SubscriptionAddress): void {
		this.lost.delete(subscription.key());
	}

	isLost(subscription: SubscriptionAddress): boolean {
		return this.lost.has(subscription.key());
	}

	empty(subscription: SubscriptionAddress): void {
		const key = subscription.key();

		this.deliveries.delete(key);
		this.parked.delete(key);
	}

	frames(subscription: SubscriptionAddress): readonly Bytes[] {
		return this.framesOf(subscription).map(({ frame }) => frame);
	}

	entries(
		subscription: SubscriptionAddress,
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

	remove(subscription: SubscriptionAddress, { position }: ParkedEntry): void {
		this.keep(subscription, (parked) => String(parked.position) !== position);
	}

	expire(subscription: SubscriptionAddress, cutoffServerMs: number): number {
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
		subscription: SubscriptionAddress,
		frame: Bytes,
		parkedAtMs: number,
	): void {
		this.parked.set(subscription.key(), [
			...this.framesOf(subscription),
			{ position: this.nextPosition, frame, parkedAtMs },
		]);
		this.nextPosition += 1;
	}

	private keep(
		subscription: SubscriptionAddress,
		kept: (parked: ParkedFrame) => boolean,
	): void {
		this.parked.set(
			subscription.key(),
			this.framesOf(subscription).filter(kept),
		);
	}

	private framesOf(subscription: SubscriptionAddress): readonly ParkedFrame[] {
		const frames = this.parked.get(subscription.key());
		if (frames === undefined) return [];

		return frames;
	}

	private deliveriesUnder(key: string): Set<string> {
		const deliveries = this.deliveries.get(key);
		if (deliveries === undefined) return new Set();

		return deliveries;
	}
}

function listedPosition(position: string): number {
	const listed = Number(position);
	if (!/^(0|[1-9][0-9]*)$/.test(position) || !Number.isSafeInteger(listed)) {
		throw new UnlistedPositionError(position);
	}

	return listed;
}
