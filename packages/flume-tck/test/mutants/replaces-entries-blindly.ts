import {
	EntryReplacement,
	TopologyEntryAddress,
	TopologyStore,
} from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class BlindReplacementStore extends TopologyStoreDecorator {
	override async replaceEntry(
		address: TopologyEntryAddress,
		{ next }: EntryReplacement,
	): Promise<boolean> {
		for (;;) {
			const stored = await this.inner.readEntry(address);
			if (stored.kind === "absent") return false;

			if (
				await this.inner.replaceEntry(address, { current: stored.bytes, next })
			)
				return true;
		}
	}
}

export class ReplacesEntriesBlindly extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new BlindReplacementStore(this.inner.topology);
	}
}
