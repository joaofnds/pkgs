import { TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class UnwrittenReplacementStore extends TopologyStoreDecorator {
	override async replaceEntry(): Promise<boolean> {
		return true;
	}
}

export class ReportsReplacementsWithoutWriting extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new UnwrittenReplacementStore(this.inner.topology);
	}
}
