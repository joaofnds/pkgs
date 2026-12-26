import { BrokerDecorator } from "@joaofnds/flume-test-support";
import { ParkingStore } from "@joaofnds/flume/adapter";

export class AdmitsEveryRedrive extends BrokerDecorator {
	override get parking(): ParkingStore {
		const inner = this.inner.parking;
		return {
			list: (subscription, page, signal) =>
				inner.list(subscription, page, signal),
			redrive: (subscription, page, rules, signal) =>
				inner.redrive(
					subscription,
					page,
					{ admit: () => {}, choose: (entry) => rules.choose(entry) },
					signal,
				),
		};
	}
}
