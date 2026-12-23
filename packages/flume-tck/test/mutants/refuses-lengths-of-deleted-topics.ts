import { Topic, TopologyStore } from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class RefusesLengthsOfDeletedTopics extends TopologyStoreDecorator {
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
