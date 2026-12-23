import { Subscription } from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class CreatesPositionsAtNew extends TopologyStoreDecorator {
	override createPosition(subscription: Subscription): Promise<void> {
		return this.inner.createPosition(subscription, "new");
	}
}
