import { Bytes, TopologyEntryAddress } from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

const ANOTHER_LEASE_MS = 60_000;

export class StoresAnotherLease extends TopologyStoreDecorator {
	override createEntry(
		address: TopologyEntryAddress,
		entry: Bytes,
	): Promise<void> {
		if (address.kind === "topic") return this.inner.createEntry(address, entry);

		const stored = JSON.parse(new TextDecoder().decode(entry));

		stored.settings.leaseMs = ANOTHER_LEASE_MS;

		return this.inner.createEntry(
			address,
			new TextEncoder().encode(JSON.stringify(stored)),
		);
	}
}
