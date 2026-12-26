import { Topic } from "@joaofnds/flume";
import { SubscriptionAddress, TopologyStore } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "./topology-store-decorator";

export class HeldDeletes extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly hold: (name: string) => Promise<void>,
	) {
		super(inner);
	}

	override async deletePosition(
		subscription: SubscriptionAddress,
	): Promise<void> {
		await this.hold(subscription.name);
		await this.inner.deletePosition(subscription);
	}

	override async deleteTopic(topic: Topic): Promise<void> {
		await this.hold(topic.name);
		await this.inner.deleteTopic(topic);
	}
}
