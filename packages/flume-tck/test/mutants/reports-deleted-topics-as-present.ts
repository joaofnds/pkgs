import {
	BrokerResource,
	TopicDeclaration,
	TopologyStore,
} from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class DeletedTopicHidingStore extends TopologyStoreDecorator {
	override async inspectTopic(
		declaration: TopicDeclaration,
	): Promise<BrokerResource> {
		const resource = await this.inner.inspectTopic(declaration);
		if (resource.kind === "absent") return { kind: "present", settings: [] };

		return resource;
	}
}

export class ReportsDeletedTopicsAsPresent extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new DeletedTopicHidingStore(this.inner.topology);
	}
}
