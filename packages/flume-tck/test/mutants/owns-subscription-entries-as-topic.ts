import { Bytes, TopologyEntryAddress, TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class TopicOwnedStore extends TopologyStoreDecorator {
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

export class OwnsSubscriptionEntriesAsTopic extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new TopicOwnedStore(this.inner.topology);
	}
}
