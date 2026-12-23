import {
	Bytes,
	StoredEntry,
	SubscriptionEntry,
	TopicEntry,
	TopologyEntryAddress,
	UnreadableRecordEntryError,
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
	const decode =
		address.kind === "topic" ? TopicEntry.decode : SubscriptionEntry.decode;

	try {
		decode(bytes);

		return true;
	} catch (cause) {
		if (cause instanceof UnreadableRecordEntryError) return false;

		throw cause;
	}
}
