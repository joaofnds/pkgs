import { StoredEntry, TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "./broker-decorator";
import { TopologyStoreDecorator } from "./topology-store-decorator";

class PresentStore extends TopologyStoreDecorator {
	override async readEntry(): Promise<StoredEntry> {
		return { kind: "present", bytes: new Uint8Array() };
	}
}

export class ReadsEveryEntryAsPresent extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new PresentStore(this.inner.topology);
	}
}
