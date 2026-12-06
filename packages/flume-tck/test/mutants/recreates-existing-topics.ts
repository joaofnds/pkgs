import { TopicDeclaration, TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class RecreatingStore extends TopologyStoreDecorator {
	override async createTopic(declaration: TopicDeclaration): Promise<void> {
		const topic = await this.inner.inspectTopic(declaration);
		if (topic.kind === "present")
			await this.inner.deleteTopic(declaration.topic);

		await this.inner.createTopic(declaration);
	}
}

export class RecreatesExistingTopics extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new RecreatingStore(this.inner.topology);
	}
}
