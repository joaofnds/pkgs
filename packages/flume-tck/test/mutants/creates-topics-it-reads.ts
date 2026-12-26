import { Retention } from "@joaofnds/flume";
import {
	StoredEntry,
	TopicDeclaration,
	TopicEntry,
	TopologyEntryAddress,
} from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class CreatesTopicsItReads extends TopologyStoreDecorator {
	override async readEntry(
		address: TopologyEntryAddress,
	): Promise<StoredEntry> {
		const stored = await this.inner.readEntry(address);
		if (stored.kind === "present" || address.kind === "subscription") {
			return stored;
		}

		const declaration = new TopicDeclaration({
			topic: address.topic,
			owner: "elsewhere",
			retention: Retention.DEFAULT,
		});

		await this.inner.createTopic(declaration);

		return {
			kind: "present",
			bytes: TopicEntry.of(declaration, 0).encode(),
		};
	}
}
