import { TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "./broker-decorator";
import { TopologyStoreDecorator } from "./topology-store-decorator";

class EntrylessStore extends TopologyStoreDecorator {
	override async createEntry(): Promise<void> {}
}

export class WritesNoEntries extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new EntrylessStore(this.inner.topology);
	}
}
