import { TopologyStore } from "@joaofnds/flume";
import { TopologyStoreDecorator } from "./topology-store-decorator";

export class StoreWithServerTimeAhead extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly aheadMs: number,
	) {
		super(inner);
	}

	override async serverTime(): Promise<number> {
		return (await this.inner.serverTime()) + this.aheadMs;
	}
}
