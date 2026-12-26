import { StoredEntry, TopologyEntryAddress } from "@joaofnds/flume/adapter";

import { readRecordEntry } from "../../src/record-entry";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReadsTombstonesAsAbsent extends TopologyStoreDecorator {
	override async readEntry(
		address: TopologyEntryAddress,
	): Promise<StoredEntry> {
		const stored = await this.inner.readEntry(address);
		const entry = readRecordEntry(stored);
		if (entry.kind === "present" && entry.state === "retired") {
			return { kind: "absent" };
		}

		return stored;
	}
}
