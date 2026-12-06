import {
	Broker,
	Subscription,
	SubscriptionStart,
	TopologyStore,
} from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class ExclusiveStore extends TopologyStoreDecorator {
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

export class RefusesExistingPositions extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly created: Set<string>,
	) {
		super(inner);
	}

	override get topology(): TopologyStore {
		return new ExclusiveStore(this.inner.topology, this.created);
	}
}
