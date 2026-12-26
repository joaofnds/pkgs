import { TopologyStore } from "@joaofnds/flume/adapter";
import { FakeBroker } from "@joaofnds/flume/testing";

import { TopologyAlteredBroker } from "../src/topology-altered-broker";
import { Decorate } from "./mutant";

export function topologyMutant(
	alter: (store: TopologyStore, healthy: FakeBroker) => TopologyStore,
): Decorate {
	return (healthy) =>
		new TopologyAlteredBroker(healthy, (store) => alter(store, healthy));
}
