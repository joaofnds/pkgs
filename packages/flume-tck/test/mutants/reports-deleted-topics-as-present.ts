import { BrokerResource, TopicDeclaration } from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class ReportsDeletedTopicsAsPresent extends TopologyStoreDecorator {
	override async inspectTopic(
		declaration: TopicDeclaration,
	): Promise<BrokerResource> {
		const resource = await this.inner.inspectTopic(declaration);
		if (resource.kind === "absent") return { kind: "present", settings: [] };

		return resource;
	}
}
