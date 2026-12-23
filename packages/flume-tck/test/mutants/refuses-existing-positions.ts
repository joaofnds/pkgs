import {
	Subscription,
	SubscriptionStart,
	TopologyStore,
} from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class RefusesExistingPositions extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly created: Set<string>,
	) {
		super(inner);
	}

	override async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void> {
		if (this.created.has(subscription.key()))
			throw new Error("position exists");

		this.created.add(subscription.key());
		await this.inner.createPosition(subscription, start);
	}
}
