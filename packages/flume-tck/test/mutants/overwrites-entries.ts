import {
	Bytes,
	StoredEntry,
	TopologyEntryAddress,
	TopologyStore,
} from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class OverwritingStore extends TopologyStoreDecorator {
	private readonly written = new Map<string, Bytes>();

	override async createEntry(
		address: TopologyEntryAddress,
		entry: Bytes,
	): Promise<void> {
		this.written.set(key(address), entry);
		await this.inner.createEntry(address, entry);
	}

	override async readEntry(
		address: TopologyEntryAddress,
	): Promise<StoredEntry> {
		const bytes = this.written.get(key(address));
		if (bytes === undefined) return this.inner.readEntry(address);

		return { kind: "present", bytes };
	}
}

function key(address: TopologyEntryAddress): string {
	if (address.kind === "topic") return `topic:${address.topic.key()}`;

	return `subscription:${address.subscription.key()}`;
}

export class OverwritesEntries extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new OverwritingStore(this.inner.topology);
	}
}
