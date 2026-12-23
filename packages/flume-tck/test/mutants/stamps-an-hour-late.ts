import { ConsumerTerms, PreparedConsumer, Subscription } from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

const HOUR_MS = 60 * 60 * 1000;

export class StampsAnHourLate extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			terms,
			(msg) =>
				deliver(
					altered(msg, { storedAtServerMs: msg.storedAtServerMs + HOUR_MS }),
				),
			signal,
		);
	}
}
