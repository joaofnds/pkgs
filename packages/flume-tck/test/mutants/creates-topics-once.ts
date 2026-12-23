import { TopicDeclaration, TopologyStore } from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class CreatesTopicsOnce extends TopologyStoreDecorator {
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
