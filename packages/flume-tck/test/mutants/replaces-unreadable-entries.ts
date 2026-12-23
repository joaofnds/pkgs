import {
	Bytes,
	StoredEntry,
	TopologyEntry,
	TopologyEntryAddress,
} from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReplacesUnreadableEntries extends TopologyStoreDecorator {
	override async readEntry(
		address: TopologyEntryAddress,
	): Promise<StoredEntry> {
		const stored = await this.inner.readEntry(address);
		if (stored.kind === "present" && !readable(stored.bytes, address))
			return { kind: "absent" };

		return stored;
	}

	override async createEntry(
		address: TopologyEntryAddress,
		entry: Bytes,
	): Promise<void> {
		const stored = await this.inner.readEntry(address);
		if (stored.kind === "present" && !readable(stored.bytes, address)) {
			await this.inner.replaceEntry(address, {
				current: stored.bytes,
				next: entry,
			});
			return;
		}

		await this.inner.createEntry(address, entry);
	}
}

function readable(bytes: Bytes, address: TopologyEntryAddress): boolean {
	try {
		TopologyEntry.decode(bytes, address.kind);
		return true;
	} catch {
		return false;
	}
}
