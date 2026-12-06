import {
	BrokerResource,
	TopicDeclaration,
	TopologyStore,
} from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class SettinglessStore extends TopologyStoreDecorator {
	override async inspectTopic(
		declaration: TopicDeclaration,
	): Promise<BrokerResource> {
		const resource = await this.inner.inspectTopic(declaration);
		if (resource.kind === "absent") return resource;

		return { kind: "present", settings: [] };
	}
}

export class ReportsNoSettings extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new SettinglessStore(this.inner.topology);
	}
}
