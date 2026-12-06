import { TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class UnchangedLimitsStore extends TopologyStoreDecorator {
	override async reconcileTopic(): Promise<void> {}
}

export class ReconcilesNoTopics extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new UnchangedLimitsStore(this.inner.topology);
	}
}
