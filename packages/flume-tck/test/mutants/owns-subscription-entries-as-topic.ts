import { Bytes, EntryAt, TopologyEntryAddress } from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class OwnsSubscriptionEntriesAsTopic extends TopologyStoreDecorator {
	override async createEntry(
		address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		if (address.kind === "topic")
			return this.inner.createEntry(address, entryAt);

		const topic = await this.inner.readEntry({
			kind: "topic",
			topic: address.subscription.topic,
		});
		if (topic.kind === "absent")
			return this.inner.createEntry(address, entryAt);

		const { owner } = JSON.parse(new TextDecoder().decode(topic.bytes));

		return this.inner.createEntry(address, (serverTimeMs) =>
			ownedBy(owner, entryAt(serverTimeMs)),
		);
	}
}

function ownedBy(owner: unknown, entry: Bytes): Bytes {
	const written = { ...JSON.parse(new TextDecoder().decode(entry)), owner };

	return new TextEncoder().encode(JSON.stringify(written));
}
