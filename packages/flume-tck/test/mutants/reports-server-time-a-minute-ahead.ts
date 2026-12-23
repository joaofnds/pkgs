import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

const MINUTE_MS = 60 * 1000;

export class ReportsServerTimeAMinuteAhead extends TopologyStoreDecorator {
	override async serverTime(): Promise<number> {
		return (await this.inner.serverTime()) + MINUTE_MS;
	}
}
