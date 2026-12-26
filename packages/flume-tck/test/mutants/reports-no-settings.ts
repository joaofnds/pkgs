import { BrokerResource, TopicDeclaration } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReportsNoSettings extends TopologyStoreDecorator {
	override async inspectTopic(
		declaration: TopicDeclaration,
	): Promise<BrokerResource> {
		const resource = await this.inner.inspectTopic(declaration);
		if (resource.kind === "absent") return resource;

		return { kind: "present", settings: [] };
	}
}
