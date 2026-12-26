import { TopologyStore } from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "./topology-store-decorator";

export class StoreWithServerTimeAhead extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly aheadMs: number,
	) {
		super(inner);
	}

	override async serverTime(): Promise<number> {
		const serverTimeMs = await this.inner.serverTime();
		return serverTimeMs + this.aheadMs;
	}
}
