import {
	PresentPosition,
	Subscription,
	TopologyStore,
} from "@joaofnds/flume/adapter";
import { FakeServerState } from "@joaofnds/flume/adapter/testing";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class CreatesPositionsOnDeletedTopics extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly server: FakeServerState,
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
