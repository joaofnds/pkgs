import { Broker } from "@joaofnds/flume/adapter";

import { StoreWithServerTimeAhead } from "./store-with-server-time-ahead";
import { TopologyAlteredBroker } from "./topology-altered-broker";

export class ServerTimeAhead {
	constructor(private readonly aheadMs: number) {}

	broker(healthy: Broker): Broker {
		return new TopologyAlteredBroker(
			healthy,
			(store) => new StoreWithServerTimeAhead(store, this.aheadMs),
		);
	}
}
