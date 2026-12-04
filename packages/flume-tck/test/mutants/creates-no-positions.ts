import { TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "./broker-decorator";
import { TopologyStoreDecorator } from "./topology-store-decorator";

class InertStore extends TopologyStoreDecorator {
	override async createPosition(): Promise<void> {}
}

export class CreatesNoPositions extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new InertStore(this.inner.topology);
	}
}
