import {
	PresentTopic,
	Retention,
	TopicDeclaration,
	TopologyStore,
} from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

type Strategy = Retention["strategy"];

export class CreatesTopicsWithStrategy extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly strategy: Strategy,
	) {
		super(inner);
	}

	override createTopic(declaration: TopicDeclaration): Promise<PresentTopic> {
		const retention =
			this.strategy === "window"
				? Retention.window({ maxAgeMs: declaration.retention.maxAgeMs })
				: Retention.untilAcknowledged({
						maxAgeMs: declaration.retention.maxAgeMs,
					});

		return this.inner.createTopic(
			new TopicDeclaration({ ...declaration, retention }),
		);
	}
}
