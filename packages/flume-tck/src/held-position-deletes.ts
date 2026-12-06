import { SubscriptionAddress, TopologyStore } from "@joaofnds/flume";
import { TopologyStoreDecorator } from "./topology-store-decorator";

export class HeldPositionDeletes extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly hold: (subscription: SubscriptionAddress) => Promise<void>,
	) {
		super(inner);
	}

	override async deletePosition(
		subscription: SubscriptionAddress,
	): Promise<void> {
		await this.hold(subscription);
		return this.inner.deletePosition(subscription);
	}
}
