import { Bytes } from "@joaofnds/flume";
import { EntryAt, TopologyEntryAddress } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class WritesNoEntries extends TopologyStoreDecorator {
	override async createEntry(
		_address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		return entryAt(await this.inner.serverTime());
	}
}
