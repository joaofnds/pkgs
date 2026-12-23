import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopologyEntry } from "../domain/topology-entry";
import { Bytes } from "../ports/codec";
import { TopologyEntryAddress, TopologyStore } from "../ports/topology-store";
import { endingUnreadable, LOST, RETIRED } from "./declaration-settlement";
import { readableEntry } from "./readable-entry";
import { TopologyEndReason } from "./topology-end";

export interface RecordedEntry {
	readonly entry: TopologyEntry;
	/** The entry as stored, which a replacement names as the one it replaces. */
	readonly bytes: Bytes;
}

/** The namespace's topology record, each entry decoded as it is read. */
export class TopologyRecord {
	constructor(private readonly store: TopologyStore) {}

	async read(
		address: TopologyEntryAddress,
	): Promise<RecordedEntry | undefined> {
		const stored = await this.store.readEntry(address);
		if (stored.kind === "absent") return undefined;

		return {
			entry: TopologyEntry.decode(stored.bytes, address.kind),
			bytes: stored.bytes,
		};
	}

	async topic(topic: Topic): Promise<TopologyEntry | undefined> {
		return (await this.read({ kind: "topic", topic }))?.entry;
	}

	/** The entry, or undefined where the record holds none or one this version cannot read. */
	async readable(
		address: TopologyEntryAddress,
	): Promise<TopologyEntry | undefined> {
		const stored = await this.store.readEntry(address);
		if (stored.kind === "absent") return undefined;

		return readableEntry(stored.bytes, address.kind);
	}

	/** Writes `own` where the record holds no entry, and answers the entry it then holds. */
	async write(
		address: TopologyEntryAddress,
		own: TopologyEntry,
	): Promise<TopologyEntry> {
		await this.store.createEntry(address, own.encode());

		return (await this.read(address))?.entry ?? own;
	}

	/** Replaces `current` with `next`, and answers false when another writer changed or removed it first. */
	replace(
		address: TopologyEntryAddress,
		current: RecordedEntry,
		next: TopologyEntry,
	): Promise<boolean> {
		return this.store.replaceEntry(address, {
			current: current.bytes,
			next: next.encode(),
		});
	}

	/** Replaces a retired entry with `own`, and answers whether the record then holds an active one, from this call or from another instance's. */
	async reactivate(
		address: TopologyEntryAddress,
		retired: RecordedEntry,
		own: TopologyEntry,
	): Promise<boolean> {
		await this.replace(address, retired, own);

		return !(await this.isRetired(address));
	}

	/** Why the record says a subscription whose position is gone has ended. */
	async endingOf(subscription: Subscription): Promise<TopologyEndReason> {
		const { topic } = subscription;
		const ending = await endingUnreadable(async () => {
			if (await this.isRetired({ kind: "subscription", subscription }))
				return RETIRED;

			if (await this.isRetired({ kind: "topic", topic })) return RETIRED;

			return LOST;
		});

		return ending.reason;
	}

	private async isRetired(address: TopologyEntryAddress): Promise<boolean> {
		return (await this.read(address))?.entry.state === "retired";
	}
}
