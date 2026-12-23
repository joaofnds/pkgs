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
	readonly bytes: Bytes;
}

interface EntryChange {
	readonly current: RecordedEntry<TopologyEntry>;
	readonly next: TopologyEntry;
}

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

	async readable<E extends TopologyEntry>(
		ref: EntryRef<E>,
	): Promise<E | undefined> {
		const stored = await this.store.readEntry(ref.address);
		if (stored.kind === "absent") return undefined;

		return readableEntry(ref, stored.bytes);
	}

	async writeIfAbsent<E extends TopologyEntry>(
		ref: EntryRef<E>,
		own: E,
	): Promise<E> {
		await this.store.createEntry(ref.address, own.encode());

		return (await this.entry(ref)) ?? own;
	}

	replace(
		{ address }: EntryRef<TopologyEntry>,
		{ current, next }: EntryChange,
	): Promise<boolean> {
		return this.store.replaceEntry(address, {
			current: current.bytes,
			next: next.encode(),
		});
	}

	async reactivate<E extends TopologyEntry>(
		ref: EntryRef<E>,
		retired: RecordedEntry<E>,
		own: E,
	): Promise<boolean> {
		await this.replace(ref, { current: retired, next: own });

		return !(await this.isRetired(ref));
	}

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
