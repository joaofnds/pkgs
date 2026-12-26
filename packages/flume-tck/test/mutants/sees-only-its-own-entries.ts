import { Bytes } from "@joaofnds/flume";
import {
	EntryAt,
	StoredEntry,
	TopologyEntryAddress,
} from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";
import { entryKey } from "../entry-key";

export class SeesOnlyItsOwnEntries extends TopologyStoreDecorator {
	private readonly written = new Map<string, Bytes>();

	override async createEntry(
		address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		const entry = entryAt(await this.inner.serverTime());

		this.written.set(entryKey(address), entry);
		await this.inner.createEntry(address, () => entry);

		return entry;
	}

	override async readEntry(
		address: TopologyEntryAddress,
	): Promise<StoredEntry> {
		const bytes = this.written.get(entryKey(address));
		if (bytes === undefined) return { kind: "absent" };

		return { kind: "present", bytes };
	}
}
