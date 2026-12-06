import { TopicDeclaration, TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class DeletedTopicRefusingStore extends TopologyStoreDecorator {
	override async reconcileTopic(declaration: TopicDeclaration): Promise<void> {
		const resource = await this.inner.inspectTopic(declaration);
		if (resource.kind === "absent")
			throw new Error(`no stream for ${declaration.topic.name}`);

		await this.inner.reconcileTopic(declaration);
	}
}

export class RefusesReconcilingDeletedTopics extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new DeletedTopicRefusingStore(this.inner.topology);
	}
}
