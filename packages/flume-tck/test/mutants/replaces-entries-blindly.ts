import {
	EntryReplacement,
	TopologyEntryAddress,
} from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReplacesEntriesBlindly extends TopologyStoreDecorator {
	override async replaceEntry(
		address: TopologyEntryAddress,
		{ next }: EntryReplacement,
	): Promise<boolean> {
		for (;;) {
			const stored = await this.inner.readEntry(address);
			if (stored.kind === "absent") return false;

			if (
				await this.inner.replaceEntry(address, { current: stored.bytes, next })
			) {
				return true;
			}
		}
	}
}
