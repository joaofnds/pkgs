import { StoredEntry, TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class AbsentStore extends TopologyStoreDecorator {
	override async readEntry(): Promise<StoredEntry> {
		return { kind: "absent" };
	}
}

export class ReadsEveryEntryAsAbsent extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new AbsentStore(this.inner.topology);
	}
}
