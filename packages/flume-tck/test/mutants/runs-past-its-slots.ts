import {
	PreparedConsumer,
	Subscription,
	SubscriptionLease,
} from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class RunsPastItsSlots extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		lease: SubscriptionLease,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const unbounded: Subscription = Object.create(sub, {
			slots: { value: Number.MAX_SAFE_INTEGER },
		});

		return this.inner.prepare(unbounded, lease, deliver, signal);
	}
}
