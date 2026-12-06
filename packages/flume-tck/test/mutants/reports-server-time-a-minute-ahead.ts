import { TopologyStore } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

const MINUTE_MS = 60 * 1000;

class MinuteAheadStore extends TopologyStoreDecorator {
	override async serverTime(): Promise<number> {
		return (await this.inner.serverTime()) + MINUTE_MS;
	}
}

export class ReportsServerTimeAMinuteAhead extends BrokerDecorator {
	private store?: TopologyStore;

	override get topology(): TopologyStore {
		this.store ??= new MinuteAheadStore(this.inner.topology);
		return this.store;
	}
}
