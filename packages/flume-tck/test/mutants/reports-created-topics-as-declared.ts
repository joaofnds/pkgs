import { PresentTopic, TopicDeclaration } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReportsCreatedTopicsAsDeclared extends TopologyStoreDecorator {
	override async createTopic(
		declaration: TopicDeclaration,
	): Promise<PresentTopic> {
		await this.inner.createTopic(declaration);
		return { kind: "present", settings: [] };
	}
}
