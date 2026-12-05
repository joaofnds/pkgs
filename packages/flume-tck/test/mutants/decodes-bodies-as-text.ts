import {
	PreparedConsumer,
	Subscription,
	SubscriptionLease,
} from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class DecodesBodiesAsText extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		lease: SubscriptionLease,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			lease,
			(msg) =>
				deliver(
					altered(msg, {
						body: new TextEncoder().encode(new TextDecoder().decode(msg.body)),
					}),
				),
			signal,
		);
	}
}
