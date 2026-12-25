import { ParkingStore } from "@joaofnds/flume/adapter";
import { BrokerDecorator } from "@joaofnds/flume-test-support";

export class ListsNothingWhileDisconnected extends BrokerDecorator {
	override get parking(): ParkingStore {
		const inner = this.inner.parking;
		return {
			list: async (subscription, page, signal) => {
				if (!this.connected) return [];

				return inner.list(subscription, page, signal);
			},
			redrive: (subscription, page, rules, signal) =>
				inner.redrive(subscription, page, rules, signal),
		};
	}
}
