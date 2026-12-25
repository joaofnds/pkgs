import { Subscription } from "../domain/subscription";
import { TopologyEntry } from "../domain/topology-entry";
import { UnreadableRecordEntryError } from "../domain/unreadable-record-entry-error";
import { Bytes } from "../ports/codec";
import { TopologyStore } from "../ports/topology-store";
import { endedIfUnreadable, LOST, RETIRED } from "./entry-outcome";
import { EntryRef, subscriptionEntry, topicEntry } from "./entry-ref";
import { TopologyEndReason } from "./topology-end";

export interface RecordedEntry<E extends TopologyEntry> {
	readonly entry: E;
	readonly bytes: Bytes;
}

export interface EntryChange {
	readonly current: RecordedEntry<TopologyEntry>;
	readonly next: TopologyEntry;
}

export class TopologyRecord {
	constructor(private readonly store: TopologyStore) {}

	async maybeRecordedEntry<E extends TopologyEntry>({
		address,
		decode,
	}: EntryRef<E>): Promise<RecordedEntry<E> | undefined> {
		const stored = await this.store.readEntry(address);
		if (stored.kind === "absent") return undefined;

		return { entry: decode(stored.bytes), bytes: stored.bytes };
	}

	async maybeEntry<E extends TopologyEntry>(
		ref: EntryRef<E>,
	): Promise<E | undefined> {
		const recorded = await this.maybeRecordedEntry(ref);
		return recorded?.entry;
	}

	async holds({ address }: EntryRef<TopologyEntry>): Promise<boolean> {
		const stored = await this.store.readEntry(address);
		return stored.kind === "present";
	}

	async maybeReadableEntry<E extends TopologyEntry>(
		ref: EntryRef<E>,
	): Promise<RecordedEntry<E> | undefined> {
		try {
			return await this.maybeRecordedEntry(ref);
		} catch (cause) {
			if (cause instanceof UnreadableRecordEntryError) return undefined;

			throw cause;
		}
	}

	async writeIfAbsent<E extends TopologyEntry>(
		{ address, decode }: EntryRef<E>,
		entryAt: (declaredAt: number) => E,
	): Promise<E> {
		return decode(
			await this.store.createEntry(address, (serverTimeMs) =>
				entryAt(serverTimeMs).encode(),
			),
		);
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
		entryAt: (declaredAt: number) => E,
	): Promise<boolean> {
		const current = await this.maybeRecordedEntry(ref);
		if (current?.entry.state !== "retired") return true;

		const next = entryAt(await this.store.serverTime());

		await this.replace(ref, { current, next });

		const retired = await this.isRetired(ref);

		return !retired;
	}

	async endingOf(subscription: Subscription): Promise<TopologyEndReason> {
		const outcome = await endedIfUnreadable(async () => {
			if (await this.isRetired(subscriptionEntry(subscription))) return RETIRED;

			if (await this.isRetired(topicEntry(subscription.topic))) return RETIRED;

			return LOST;
		});
		return outcome.ending.reason;
	}

	private async isRetired(ref: EntryRef<TopologyEntry>): Promise<boolean> {
		const entry = await this.maybeEntry(ref);
		return entry?.state === "retired";
	}
}
