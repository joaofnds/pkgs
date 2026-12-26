import { BrokerResource, TopicDeclaration } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReportsRecordedTopicsAsPresent extends TopologyStoreDecorator {
	override async inspectTopic(
		declaration: TopicDeclaration,
	): Promise<BrokerResource> {
		const recorded = await this.inner.readEntry({
			kind: "topic",
			topic: declaration.topic,
		});
		if (recorded.kind === "present") return { kind: "present", settings: [] };

		return this.inner.inspectTopic(declaration);
	}
}
