import {
	PresentTopic,
	TopicDeclaration,
	TopologyStore,
} from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class CreatesTopicsOnce extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly created: Set<string>,
	) {
		super(inner);
	}

	override async createTopic(
		declaration: TopicDeclaration,
	): Promise<PresentTopic> {
		if (this.created.has(declaration.topic.name)) {
			return { kind: "present", settings: [] };
		}

		this.created.add(declaration.topic.name);

		return this.inner.createTopic(declaration);
	}
}
