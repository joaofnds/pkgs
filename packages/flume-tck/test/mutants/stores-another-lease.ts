import { Bytes, TopologyEntryAddress, TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

const ANOTHER_LEASE_MS = 60_000;

class AnotherLeaseStore extends TopologyStoreDecorator {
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

export class StoresAnotherLease extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new AnotherLeaseStore(this.inner.topology);
	}
}
