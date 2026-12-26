import { Retention } from "@joaofnds/flume";
import { PresentTopic, TopicDeclaration } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class HoldsTopicsWithoutLimits extends TopologyStoreDecorator {
	override createTopic(declaration: TopicDeclaration): Promise<PresentTopic> {
		return this.inner.createTopic(unlimited(declaration));
	}

	override reconcileTopic(declaration: TopicDeclaration): Promise<void> {
		return this.inner.reconcileTopic(unlimited(declaration));
	}
}

function unlimited(declaration: TopicDeclaration): TopicDeclaration {
	const { strategy, maxAgeMs } = declaration.retention;
	const retention =
		strategy === "window"
			? Retention.window({ maxAgeMs })
			: Retention.untilAcknowledged({ maxAgeMs });

	return new TopicDeclaration({ ...declaration, retention });
}
