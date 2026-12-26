import { SubscriptionStart } from "@joaofnds/flume";
import { PresentPosition, Subscription } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReportsCreatedPositionsAsDeclared extends TopologyStoreDecorator {
	override async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PresentPosition> {
		const created = await this.inner.createPosition(subscription, start);
		return { ...created, leaseMs: subscription.leaseMs };
	}
}
