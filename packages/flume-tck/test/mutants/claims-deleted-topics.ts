import { Topic } from "@joaofnds/flume";
import {
	BrokerResource,
	PresentTopic,
	TopicDeclaration,
	TopologyStore,
} from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ClaimsDeletedTopics extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly claimed: Set<string>,
	) {
		super(inner);
	}

	override async deleteTopic(topic: Topic): Promise<void> {
		this.claimed.add(topic.name);
	}

	override async createTopic(
		declaration: TopicDeclaration,
	): Promise<PresentTopic> {
		const created = await this.inner.createTopic(declaration);

		this.claimed.delete(declaration.topic.name);

		return created;
	}

	override async inspectTopic(
		declaration: TopicDeclaration,
	): Promise<BrokerResource> {
		if (this.claimed.has(declaration.topic.name)) return { kind: "absent" };

		return this.inner.inspectTopic(declaration);
	}
}
