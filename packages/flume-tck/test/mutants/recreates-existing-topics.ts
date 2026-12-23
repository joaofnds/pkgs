import { TopicDeclaration } from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class RecreatesExistingTopics extends TopologyStoreDecorator {
	override async createTopic(declaration: TopicDeclaration): Promise<void> {
		const topic = await this.inner.inspectTopic(declaration);
		if (topic.kind === "present")
			await this.inner.deleteTopic(declaration.topic);

		await this.inner.createTopic(declaration);
	}
}
