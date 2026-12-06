import { TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class InertStore extends TopologyStoreDecorator {
	override async createPosition(): Promise<void> {}
}

export class CreatesNoPositions extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new InertStore(this.inner.topology);
	}
}
