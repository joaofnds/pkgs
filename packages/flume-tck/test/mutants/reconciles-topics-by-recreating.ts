import { TopicDeclaration } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReconcilesTopicsByRecreating extends TopologyStoreDecorator {
	override async reconcileTopic(declaration: TopicDeclaration): Promise<void> {
		await this.inner.deleteTopic(declaration.topic);
		await this.inner.createTopic(declaration);
	}
}
