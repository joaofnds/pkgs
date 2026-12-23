import { Bytes, TopologyEntryAddress } from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class OwnsSubscriptionEntriesAsTopic extends TopologyStoreDecorator {
	override async createEntry(
		address: TopologyEntryAddress,
		entry: Bytes,
	): Promise<void> {
		if (address.kind === "topic") return this.inner.createEntry(address, entry);

		const topic = await this.inner.readEntry({
			kind: "topic",
			topic: address.subscription.topic,
		});
		if (topic.kind === "absent") return this.inner.createEntry(address, entry);

		const { owner } = JSON.parse(new TextDecoder().decode(topic.bytes));
		const written = { ...JSON.parse(new TextDecoder().decode(entry)), owner };

		await this.inner.createEntry(
			address,
			new TextEncoder().encode(JSON.stringify(written)),
		);
	}
}
