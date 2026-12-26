import { Bytes } from "@joaofnds/flume";
import {
	EntryAt,
	EntryReplacement,
	TopologyEntryAddress,
	TopologyStore,
} from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";
import { entryKey } from "../entry-key";

type Slots = Map<string, number>;

export class SizesEntriesAtFirstWrite extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly slots: Slots,
	) {
		super(inner);
	}

	override async createEntry(
		address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		const stored = await this.inner.createEntry(address, entryAt);

		if (!this.slots.has(entryKey(address))) {
			this.slots.set(entryKey(address), stored.byteLength);
		}

		return stored;
	}

	override replaceEntry(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): Promise<boolean> {
		const slot = this.slots.get(entryKey(address));
		if (slot === undefined) {
			return this.inner.replaceEntry(address, { current, next });
		}

		return this.inner.replaceEntry(address, {
			current,
			next: next.subarray(0, slot),
		});
	}
}
