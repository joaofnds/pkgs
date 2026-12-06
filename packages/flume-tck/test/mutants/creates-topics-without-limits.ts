import { Retention, TopicDeclaration, TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class UnlimitedStore extends TopologyStoreDecorator {
	override createTopic(declaration: TopicDeclaration): Promise<void> {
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

export class CreatesTopicsWithoutLimits extends BrokerDecorator {
	override get topology(): TopologyStore {
		return new UnlimitedStore(this.inner.topology);
	}
}
