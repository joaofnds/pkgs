import {
	Broker,
	Bytes,
	EntryReplacement,
	TopologyEntryAddress,
	TopologyStore,
} from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

type Slots = Map<string, number>;

class FixedSlotStore extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly slots: Slots,
	) {
		super(inner);
	}

	override async createEntry(
		address: TopologyEntryAddress,
		entry: Bytes,
	): Promise<void> {
		if (!this.slots.has(key(address)))
			this.slots.set(key(address), entry.byteLength);

		await this.inner.createEntry(address, entry);
	}

	override replaceEntry(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): Promise<boolean> {
		const slot = this.slots.get(key(address)) ?? next.byteLength;

		return this.inner.replaceEntry(address, {
			current,
			next: next.subarray(0, slot),
		});
	}
}

function key(address: TopologyEntryAddress): string {
	if (address.kind === "topic") return `topic:${address.topic.key()}`;

	return `subscription:${address.subscription.key()}`;
}

export class SizesEntriesAtFirstWrite extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly slots: Slots,
	) {
		super(inner);
	}

	override get topology(): TopologyStore {
		return new FixedSlotStore(this.inner.topology, this.slots);
	}
}
