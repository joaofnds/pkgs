import { Broker, TopologyStore } from "@joaofnds/flume/adapter";
import { BrokerDecorator } from "@joaofnds/flume-test-support";

export class TopologyAlteredBroker extends BrokerDecorator {
	private readonly altered: TopologyStore;

	constructor(inner: Broker, alter: (store: TopologyStore) => TopologyStore) {
		super(inner);
		this.altered = alter(inner.topology);
	}

	override get topology(): TopologyStore {
		return this.altered;
	}
}
