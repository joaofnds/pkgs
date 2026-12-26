import { PresentTopic, TopicDeclaration } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class RecreatesExistingTopics extends TopologyStoreDecorator {
	override async createTopic(
		declaration: TopicDeclaration,
	): Promise<PresentTopic> {
		const topic = await this.inner.inspectTopic(declaration);
		if (topic.kind === "present") {
			await this.inner.deleteTopic(declaration.topic);
		}

		return this.inner.createTopic(declaration);
	}
}
