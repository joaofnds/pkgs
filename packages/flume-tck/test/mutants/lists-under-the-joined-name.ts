import { ParkingStore, SubscriptionAddress } from "@joaofnds/flume/adapter";
import { BrokerDecorator } from "@joaofnds/flume-test-support";

function joined(subscription: SubscriptionAddress): SubscriptionAddress {
	const path = `${subscription.namespace}.${subscription.name}`;
	const split = path.lastIndexOf(".");

	return new SubscriptionAddress({
		topic: subscription.topic,
		namespace: path.slice(0, split),
		name: path.slice(split + 1),
	});
}

export class ListsUnderTheJoinedName extends BrokerDecorator {
	override get parking(): ParkingStore {
		const inner = this.inner.parking;
		return {
			list: (subscription, page, signal) =>
				inner.list(joined(subscription), page, signal),
			redrive: (subscription, page, rules, signal) =>
				inner.redrive(joined(subscription), page, rules, signal),
		};
	}
}
