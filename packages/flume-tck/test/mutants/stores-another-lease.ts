import { Bytes } from "@joaofnds/flume";
import { EntryAt, TopologyEntryAddress } from "@joaofnds/flume/adapter";

import { changedRecordEntry } from "../../src/record-entry";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

const ANOTHER_LEASE_MS = 60_000;

export class StoresAnotherLease extends TopologyStoreDecorator {
	override createEntry(
		address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		if (address.kind === "topic") {
			return this.inner.createEntry(address, entryAt);
		}

		return this.inner.createEntry(address, (serverTimeMs) =>
			changedRecordEntry(entryAt(serverTimeMs), {
				settings: { leaseMs: ANOTHER_LEASE_MS },
			}),
		);
	}
}
