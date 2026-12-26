import { SubscriptionStart } from "@joaofnds/flume";
import {
	PresentPosition,
	Subscription,
	TopologyStore,
} from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class CreatesPositionsOnce extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly created: Set<string>,
	) {
		super(inner);
	}

	override async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PresentPosition> {
		if (this.created.has(subscription.key())) {
			return { kind: "present", settings: [] };
		}

		this.created.add(subscription.key());

		return this.inner.createPosition(subscription, start);
	}
}
