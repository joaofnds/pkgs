import { Bytes, UnreadableRecordEntryError } from "@joaofnds/flume";
import {
	EntryAt,
	StoredEntry,
	SubscriptionEntry,
	TopicEntry,
	TopologyEntryAddress,
} from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReplacesUnreadableEntries extends TopologyStoreDecorator {
	override async readEntry(
		address: TopologyEntryAddress,
	): Promise<StoredEntry> {
		const stored = await this.inner.readEntry(address);
		if (stored.kind === "present" && !readable(stored.bytes, address)) {
			return { kind: "absent" };
		}

		return stored;
	}

	override async createEntry(
		address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		const stored = await this.inner.readEntry(address);
		if (stored.kind === "absent" || readable(stored.bytes, address)) {
			return this.inner.createEntry(address, entryAt);
		}

		const next = entryAt(await this.inner.serverTime());

		await this.inner.replaceEntry(address, { current: stored.bytes, next });

		return next;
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
