import { Bytes } from "@joaofnds/flume";
import { EntryAt, TopologyEntryAddress } from "@joaofnds/flume/adapter";

import {
	changedRecordEntry,
	readPresentRecordEntry,
} from "../../src/record-entry";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class OwnsSubscriptionEntriesAsTopic extends TopologyStoreDecorator {
	override async createEntry(
		address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		if (address.kind === "topic") {
			return this.inner.createEntry(address, entryAt);
		}

		const topic = await this.inner.readEntry({
			kind: "topic",
			topic: address.subscription.topic,
		});
		if (topic.kind === "absent") {
			return this.inner.createEntry(address, entryAt);
		}

		const entry = readPresentRecordEntry(topic.bytes);

		return this.inner.createEntry(address, (serverTimeMs) =>
			changedRecordEntry(entryAt(serverTimeMs), {
				fields: { owner: entry.owner },
			}),
		);
	}
}
