import { SubscriptionStart } from "@joaofnds/flume";
import {
	PositionResource,
	PresentPosition,
	Subscription,
	SubscriptionAddress,
	TopologyStore,
} from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ClaimsDeletedPositions extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly claimed: Set<string>,
	) {
		super(inner);
	}

	override async deletePosition(
		subscription: SubscriptionAddress,
	): Promise<void> {
		this.claimed.add(subscription.key());
	}

	override async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PresentPosition> {
		const created = await this.inner.createPosition(subscription, start);

		this.claimed.delete(subscription.key());

		return created;
	}

	override async inspectPosition(
		subscription: Subscription,
	): Promise<PositionResource> {
		if (this.claimed.has(subscription.key())) {
			return { kind: "absent", lost: ["messages", "parking"] };
		}

		return this.inner.inspectPosition(subscription);
	}
}
