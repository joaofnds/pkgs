import { Topic } from "@joaofnds/flume";
import { TopologyStore } from "@joaofnds/flume/adapter";
import { FakeBroker } from "@joaofnds/flume/testing";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class KeepsLengthsOfDeletedTopics extends TopologyStoreDecorator {
	private lastLength = 0;

	constructor(
		inner: TopologyStore,
		private readonly healthy: FakeBroker,
	) {
		super(inner);
	}

	override async topicLength(topic: Topic): Promise<number> {
		if (this.healthy.server.inspectTopic(topic).kind === "absent") {
			return this.lastLength;
		}

		this.lastLength = await this.inner.topicLength(topic);

		return this.lastLength;
	}
}
