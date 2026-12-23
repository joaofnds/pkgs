import { Bytes, EntryAt, TopologyEntryAddress } from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

const ANOTHER_LEASE_MS = 60_000;

export class StoresAnotherLease extends TopologyStoreDecorator {
	override createEntry(
		address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		if (address.kind === "topic")
			return this.inner.createEntry(address, entryAt);

		return this.inner.createEntry(address, (serverTimeMs) =>
			withAnotherLease(entryAt(serverTimeMs)),
		);
	}
}

function withAnotherLease(entry: Bytes): Bytes {
	const stored = JSON.parse(new TextDecoder().decode(entry));

	stored.settings.leaseMs = ANOTHER_LEASE_MS;

	return new TextEncoder().encode(JSON.stringify(stored));
}
