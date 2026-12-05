import {
	PreparedConsumer,
	Subscription,
	SubscriptionLease,
} from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class IgnoresStop extends BrokerDecorator {
	override async prepare(
		sub: Subscription,
		lease: SubscriptionLease,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.inner.prepare(sub, lease, deliver, signal);

		return {
			lifetime: prepared.lifetime,
			activate: () => prepared.activate(),
			stop: async () => {},
		};
	}

	override async close(): Promise<void> {}
}
