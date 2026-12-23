import { Broker } from "@joaofnds/flume";
import { StoreWithServerTimeAhead } from "./store-with-server-time-ahead";
import { TopologyAlteredBroker } from "./topology-altered-broker";

/** Gives one instance a server time this far ahead, so it finds every message that much older than it is. */
export class ServerTimeAhead {
	constructor(private readonly aheadMs: number) {}

	broker(healthy: Broker): Broker {
		return new TopologyAlteredBroker(
			healthy,
			(store) => new StoreWithServerTimeAhead(store, this.aheadMs),
		);
	}
}
