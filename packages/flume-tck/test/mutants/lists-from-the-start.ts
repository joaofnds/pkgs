import { ParkingStore } from "@joaofnds/flume/adapter";
import { BrokerDecorator } from "@joaofnds/flume-test-support";

export class ListsFromTheStart extends BrokerDecorator {
	override get parking(): ParkingStore {
		const inner = this.inner.parking;
		return {
			list: (subscription, page, signal) =>
				inner.list(subscription, { limit: page.limit }, signal),
			redrive: (subscription, page, rules, signal) =>
				inner.redrive(subscription, page, rules, signal),
		};
	}
}
