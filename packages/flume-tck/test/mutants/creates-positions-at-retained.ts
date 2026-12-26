import { PresentPosition, Subscription } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class CreatesPositionsAtRetained extends TopologyStoreDecorator {
	override createPosition(
		subscription: Subscription,
	): Promise<PresentPosition> {
		return this.inner.createPosition(subscription, "retained");
	}
}
