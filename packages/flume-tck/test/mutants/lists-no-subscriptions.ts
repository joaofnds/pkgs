import { SubscriptionAddress, TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class EmptyIndexStore extends TopologyStoreDecorator {
	override async listSubscriptions(): Promise<readonly SubscriptionAddress[]> {
		return [];
	}
}

export class ListsNoSubscriptions extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new EmptyIndexStore(this.inner.topology);
	}
}
