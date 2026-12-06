import { Subscription, TopologyStore } from "@joaofnds/flume";
import { FakeBroker, FakeServer } from "@joaofnds/flume/testing";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class LossBlindStore extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly server: FakeServer,
	) {
		super(inner);
	}

	override async createPosition(subscription: Subscription): Promise<void> {
		this.server.seedPosition(subscription, []);
	}
}

export class CreatesPositionsOnDeletedTopics extends BrokerDecorator {
	constructor(private readonly healthy: FakeBroker) {
		super(healthy);
	}

	override get topology(): TopologyStore {
		return new LossBlindStore(this.inner.topology, this.healthy.server);
	}
}
