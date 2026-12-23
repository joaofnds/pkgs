import { StoredEntry, TopologyEntryAddress } from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";
import { entryKey } from "../entry-key";

export class KeepsFirstEntryReads extends TopologyStoreDecorator {
	private readonly reads = new Map<string, Promise<StoredEntry>>();

	override readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		const key = entryKey(address);
		const read = this.reads.get(key) ?? this.inner.readEntry(address);

		this.reads.set(key, read);

		return read;
	}
}
