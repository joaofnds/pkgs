import { TopicDeclaration, TopologyStore } from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class RememberingStore extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly created: Set<string>,
	) {
		super(inner);
	}

	override async createTopic(declaration: TopicDeclaration): Promise<void> {
		if (this.created.has(declaration.topic.name)) return;

		this.created.add(declaration.topic.name);
		await this.inner.createTopic(declaration);
	}
}

export class CreatesTopicsOnce extends BrokerDecorator {
	constructor(
		healthy: FakeBroker,
		private readonly created: Set<string>,
	) {
		super(healthy);
	}

	override get topology(): TopologyStore {
		return new RememberingStore(this.inner.topology, this.created);
	}
}
