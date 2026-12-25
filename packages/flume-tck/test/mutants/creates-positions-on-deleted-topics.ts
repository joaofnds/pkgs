import {
	PresentPosition,
	Subscription,
	TopologyStore,
} from "@joaofnds/flume/adapter";
import { FakeServer } from "@joaofnds/flume/testing";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class CreatesPositionsOnDeletedTopics extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly server: Pick<FakeServer, "seedPosition">,
	) {
		super(inner);
	}

	override async createPosition(
		subscription: Subscription,
	): Promise<PresentPosition> {
		this.server.seedPosition(subscription, []);
		return { kind: "present", settings: [] };
	}
}
