import { SubscriptionAddress } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ListsNoSubscriptions extends TopologyStoreDecorator {
	override async listSubscriptions(): Promise<readonly SubscriptionAddress[]> {
		return [];
	}
}
