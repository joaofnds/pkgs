import {
	Retention,
	StoredEntry,
	TopicDeclaration,
	TopologyEntry,
	TopologyEntryAddress,
	TopologyStore,
} from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class PresentStore extends TopologyStoreDecorator {
	override async readEntry(
		address: TopologyEntryAddress,
	): Promise<StoredEntry> {
		const stored = await this.inner.readEntry(address);
		if (stored.kind === "present" || address.kind === "subscription")
			return stored;

		const declaration = new TopicDeclaration({
			topic: address.topic,
			owner: "elsewhere",
			retention: Retention.DEFAULT,
		});

		return {
			kind: "present",
			bytes: TopologyEntry.forTopic(declaration, 0).encode(),
		};
	}
}

export class ReadsEveryTopicEntryAsPresent extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new PresentStore(this.inner.topology);
	}
}
