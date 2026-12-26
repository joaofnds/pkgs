import { Retention } from "@joaofnds/flume";
import {
	PresentTopic,
	TopicDeclaration,
	TopologyStore,
} from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

type Strategy = Retention["strategy"];

export class HoldsTopicsUnderStrategy extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly strategy: Strategy,
	) {
		super(inner);
	}

	override createTopic(declaration: TopicDeclaration): Promise<PresentTopic> {
		return this.inner.createTopic(this.altered(declaration));
	}

	override reconcileTopic(declaration: TopicDeclaration): Promise<void> {
		return this.inner.reconcileTopic(this.altered(declaration));
	}

	private altered(declaration: TopicDeclaration): TopicDeclaration {
		const maxAgeMs = declaration.retention.maxAgeMs;
		const retention =
			this.strategy === "window"
				? Retention.window({ maxAgeMs })
				: Retention.untilAcknowledged({ maxAgeMs });

		return new TopicDeclaration({ ...declaration, retention });
	}
}
