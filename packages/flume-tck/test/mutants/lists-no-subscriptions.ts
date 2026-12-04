import { SubscriptionAddress, TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "./broker-decorator";
import { TopologyStoreDecorator } from "./topology-store-decorator";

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
