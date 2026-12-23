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
		const { maxAgeMs } = declaration.retention;
		const retention =
			this.strategy === "window"
				? Retention.window({ maxAgeMs })
				: Retention.untilAcknowledged({ maxAgeMs });

		return this.inner.createTopic(
			new TopicDeclaration({ ...declaration, retention }),
		);
	}
}
