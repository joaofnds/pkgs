import { Broker, TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "./broker-decorator";

export class TopologyAlteredBroker extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly alter: (store: TopologyStore) => TopologyStore,
	) {
		super(inner);
	}

	override get topology(): TopologyStore {
		return this.alter(this.inner.topology);
	}
}
