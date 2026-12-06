import { TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class KeepingStore extends TopologyStoreDecorator {
	override async deleteTopic(): Promise<void> {}
}

export class DeletesNoTopics extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new KeepingStore(this.inner.topology);
	}
}
