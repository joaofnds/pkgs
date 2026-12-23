import { Bytes, StoredEntry, TopologyEntryAddress } from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";
import { entryKey } from "../entry-key";

export class OverwritesEntries extends TopologyStoreDecorator {
	private readonly written = new Map<string, Bytes>();

	override async createEntry(
		address: TopologyEntryAddress,
		entry: Bytes,
	): Promise<void> {
		this.written.set(entryKey(address), entry);
		await this.inner.createEntry(address, entry);
	}

	override async readEntry(
		address: TopologyEntryAddress,
	): Promise<StoredEntry> {
		const bytes = this.written.get(entryKey(address));
		if (bytes === undefined) return this.inner.readEntry(address);

		return { kind: "present", bytes };
	}
}
