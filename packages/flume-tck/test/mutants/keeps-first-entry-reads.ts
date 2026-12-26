import { StoredEntry, TopologyEntryAddress } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";
import { entryKey } from "../entry-key";

export class KeepsFirstEntryReads extends TopologyStoreDecorator {
	private readonly reads = new Map<string, Promise<StoredEntry>>();

	override readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		const key = entryKey(address);
		const first = this.reads.get(key);
		if (first !== undefined) return first;

		const read = this.inner.readEntry(address);

		this.reads.set(key, read);

		return read;
	}
}
