import {
	Broker,
	DeliveredMessage,
	Hold,
	PreparedConsumer,
	Subscription,
	SubscriptionLease,
} from "@joaofnds/flume";
import { altered } from "./altered";
import { BrokerDecorator, Deliver } from "./broker-decorator";
import { Collector } from "./collector";

/**
 * Holds back every lease extension of one instance until `resume()`, the way
 * a host that pauses the process lets none out, and records what the broker
 * answers to each extension and hand-back.
 */
export class HolderPause {
	private readonly resumed = Promise.withResolvers<void>();

	constructor(
		readonly extensions: Collector<Hold>,
		readonly handBacks: Collector<Hold>,
	) {}

	resume(): void {
		this.resumed.resolve();
	}

	broker(inner: Broker): Broker {
		return new PausedBroker(inner, (msg) => this.paused(msg));
	}

	private paused(msg: DeliveredMessage): DeliveredMessage {
		return altered(msg, {
			extend: async () => {
				await this.resumed.promise;
				const hold = await msg.extend();

				this.extensions.add(hold);
				return hold;
			},
			nack: async (delayMs) => {
				const hold = await msg.nack(delayMs);

				this.handBacks.add(hold);
				return hold;
			},
		});
	}
}

class PausedBroker extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly pause: (msg: DeliveredMessage) => DeliveredMessage,
	) {
		super(inner);
	}

	override prepare(
		sub: Subscription,
		lease: SubscriptionLease,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			lease,
			(msg) => deliver(this.pause(msg)),
			signal,
		);
	}
}
