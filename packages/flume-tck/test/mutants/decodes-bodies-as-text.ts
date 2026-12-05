import { PreparedConsumer, Subscription } from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class DecodesBodiesAsText extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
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
