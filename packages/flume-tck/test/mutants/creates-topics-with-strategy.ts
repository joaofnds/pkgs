import {
	Broker,
	Retention,
	TopicDeclaration,
	TopologyStore,
} from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

type Strategy = Retention["strategy"];

class StrategyStore extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly strategy: Strategy,
	) {
		super(inner);
	}

	override createTopic(declaration: TopicDeclaration): Promise<void> {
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

export class CreatesTopicsWithStrategy extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly strategy: Strategy,
	) {
		super(inner);
	}

	override get topology(): TopologyStore {
		return new StrategyStore(this.inner.topology, this.strategy);
	}
}
