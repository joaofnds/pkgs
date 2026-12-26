import { Bytes } from "@joaofnds/flume";
import {
	EntryAt,
	StoredEntry,
	TopologyEntryAddress,
} from "@joaofnds/flume/adapter";

import { NAMESPACE } from "../../src/drivers/case-names";
import { changedRecordEntry } from "../../src/record-entry";
import { ReplacesEntriesBlindly } from "./replaces-entries-blindly";

export class OwnsEveryEntry extends ReplacesEntriesBlindly {
	override async createEntry(
		address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		return owned(await this.inner.createEntry(address, entryAt));
	}

	override async readEntry(
		address: TopologyEntryAddress,
	): Promise<StoredEntry> {
		const stored = await this.inner.readEntry(address);
		if (stored.kind === "absent") return stored;

		return { kind: "present", bytes: owned(stored.bytes) };
	}
}

function owned(entry: Bytes): Bytes {
	return changedRecordEntry(entry, { fields: { owner: NAMESPACE } });
}
