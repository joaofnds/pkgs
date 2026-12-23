import { Subscription } from "../domain/subscription";
import { TopologyEntry } from "../domain/topology-entry";
import { Bytes } from "../ports/codec";
import { TopologyStore } from "../ports/topology-store";
import { endingUnreadable, LOST, RETIRED } from "./declaration-settlement";
import { EntryRef, subscriptionEntry, topicEntry } from "./entry-ref";
import { readableEntry } from "./readable-entry";
import { TopologyEndReason } from "./topology-end";

export interface RecordedEntry<E extends TopologyEntry> {
	readonly entry: E;
	/** The entry as stored, which a replacement names as the one it replaces. */
	readonly bytes: Bytes;
}

interface EntryChange {
	readonly current: RecordedEntry<TopologyEntry>;
	readonly next: TopologyEntry;
}

/** The namespace's topology record, each entry decoded as it is read. */
export class TopologyRecord {
	constructor(private readonly store: TopologyStore) {}

	async read<E extends TopologyEntry>({
		address,
		decode,
	}: EntryRef<E>): Promise<RecordedEntry<E> | undefined> {
		const stored = await this.store.readEntry(address);
		if (stored.kind === "absent") return undefined;

		return { entry: decode(stored.bytes), bytes: stored.bytes };
	}

	async entry<E extends TopologyEntry>(
		ref: EntryRef<E>,
	): Promise<E | undefined> {
		return (await this.read(ref))?.entry;
	}

	/** The entry, or undefined where the record holds none or one this version cannot read. */
	async readable<E extends TopologyEntry>(
		ref: EntryRef<E>,
	): Promise<E | undefined> {
		const stored = await this.store.readEntry(ref.address);
		if (stored.kind === "absent") return undefined;

		return readableEntry(ref, stored.bytes);
	}

	/** Writes `own` where the record holds no entry, and answers the entry it then holds. */
	async write<E extends TopologyEntry>(ref: EntryRef<E>, own: E): Promise<E> {
		await this.store.createEntry(ref.address, own.encode());

		return (await this.entry(ref)) ?? own;
	}

	/** Replaces `current` with `next`, and answers false when another writer changed or removed it first. */
	replace(
		{ address }: EntryRef<TopologyEntry>,
		{ current, next }: EntryChange,
	): Promise<boolean> {
		return this.store.replaceEntry(address, {
			current: current.bytes,
			next: next.encode(),
		});
	}

	/** Replaces a retired entry with `own`, and answers whether the record then holds an active one, from this call or from another instance's. */
	async reactivate<E extends TopologyEntry>(
		ref: EntryRef<E>,
		retired: RecordedEntry<E>,
		own: E,
	): Promise<boolean> {
		await this.replace(ref, { current: retired, next: own });

		return !(await this.isRetired(ref));
	}

	/** Why the record says a subscription whose position is gone has ended. */
	async endingOf(subscription: Subscription): Promise<TopologyEndReason> {
		const ending = await endingUnreadable(async () => {
			if (await this.isRetired(subscriptionEntry(subscription))) return RETIRED;

			if (await this.isRetired(topicEntry(subscription.topic))) return RETIRED;

			return LOST;
		});

		return ending.reason;
	}

	private async isRetired(ref: EntryRef<TopologyEntry>): Promise<boolean> {
		return (await this.entry(ref))?.state === "retired";
	}
}
