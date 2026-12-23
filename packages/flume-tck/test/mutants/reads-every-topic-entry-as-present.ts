import {
	Retention,
	StoredEntry,
	TopicDeclaration,
	TopologyEntry,
	TopologyEntryAddress,
} from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReadsEveryTopicEntryAsPresent extends TopologyStoreDecorator {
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
