import {
	StoredEntry,
	TopologyEntryAddress,
	TopologyStore,
} from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class FirstReadStore extends TopologyStoreDecorator {
	private readonly reads = new Map<string, Promise<StoredEntry>>();

	override readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		const key =
			address.kind === "topic"
				? `topic:${address.topic.name}`
				: `subscription:${address.subscription.namespace}:${address.subscription.name}`;
		const read = this.reads.get(key) ?? this.inner.readEntry(address);

		this.reads.set(key, read);

		return read;
	}
}

export class KeepsFirstEntryReads extends BrokerDecorator {
	private store?: TopologyStore;

	override get topology(): TopologyStore {
		this.store ??= new FirstReadStore(this.inner.topology);
		return this.store;
	}
}
