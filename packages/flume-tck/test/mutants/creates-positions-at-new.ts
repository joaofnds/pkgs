import { Subscription, TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class NewOnlyStore extends TopologyStoreDecorator {
	override createPosition(subscription: Subscription): Promise<void> {
		return this.inner.createPosition(subscription, "new");
	}
}

export class CreatesPositionsAtNew extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new NewOnlyStore(this.inner.topology);
	}
}
