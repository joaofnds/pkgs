import { ParkingStore } from "@joaofnds/flume/adapter";
import { BrokerDecorator } from "@joaofnds/flume-test-support";

export class IgnoresRedriveSignal extends BrokerDecorator {
	override get parking(): ParkingStore {
		const inner = this.inner.parking;
		return {
			list: (subscription, page, signal) =>
				inner.list(subscription, page, signal),
			redrive: (subscription, page, rules) =>
				inner.redrive(subscription, page, rules, new AbortController().signal),
		};
	}
}
