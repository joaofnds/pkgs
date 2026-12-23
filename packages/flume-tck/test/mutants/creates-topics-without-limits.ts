import { PresentTopic, Retention, TopicDeclaration } from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class CreatesTopicsWithoutLimits extends TopologyStoreDecorator {
	override createTopic(declaration: TopicDeclaration): Promise<PresentTopic> {
		const { strategy, maxAgeMs } = declaration.retention;
		const retention =
			strategy === "window"
				? Retention.window({ maxAgeMs })
				: Retention.untilAcknowledged({ maxAgeMs });

		return this.inner.createTopic(
			new TopicDeclaration({ ...declaration, retention }),
		);
	}
}
