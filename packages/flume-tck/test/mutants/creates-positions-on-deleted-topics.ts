import { Subscription, TopologyStore } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class CreatesPositionsOnDeletedTopics extends TopologyStoreDecorator {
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
