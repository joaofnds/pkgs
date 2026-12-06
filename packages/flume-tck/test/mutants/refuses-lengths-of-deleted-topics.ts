import { Topic, TopologyStore } from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class DeletedTopicLengthRefusingStore extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly healthy: FakeBroker,
	) {
		super(inner);
	}

	override async topicLength(topic: Topic): Promise<number> {
		if (this.healthy.server.inspectTopic(topic).kind === "absent")
			throw new Error(`no stream for ${topic.name}`);

		return this.inner.topicLength(topic);
	}
}

export class RefusesLengthsOfDeletedTopics extends BrokerDecorator {
	constructor(private readonly healthy: FakeBroker) {
		super(healthy);
	}

	override get topology(): TopologyStore {
		return new DeletedTopicLengthRefusingStore(
			this.inner.topology,
			this.healthy,
		);
	}
}
