import { TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "./broker-decorator";
import { TopologyStoreDecorator } from "./topology-store-decorator";

class KeepingStore extends TopologyStoreDecorator {
	override async deletePosition(): Promise<void> {}
}

export class DeletesNoPositions extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new KeepingStore(this.inner.topology);
	}
}
