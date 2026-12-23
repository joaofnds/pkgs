import { TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class UnchangedPositionsStore extends TopologyStoreDecorator {
	override async reconcilePosition(): Promise<void> {}
}

export class ReconcilesNoPositions extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new UnchangedPositionsStore(this.inner.topology);
	}
}
