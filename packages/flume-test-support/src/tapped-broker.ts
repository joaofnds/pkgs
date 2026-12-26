import { Bytes, EventId, Topic } from "@joaofnds/flume";
import {
	Broker,
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
	RetentionSweep,
	Subscription,
} from "@joaofnds/flume/adapter";

import { BrokerDecorator, Deliver } from "./broker-decorator";
import { RetentionTaps, TappedRetention } from "./tapped-retention";

export interface BrokerTaps extends RetentionTaps {
	delivered?(sub: Subscription, message: DeliveredMessage): DeliveredMessage;
	handling?(
		message: DeliveredMessage,
		handle: () => Promise<void>,
	): Promise<void>;
	publish?(send: () => Promise<void>): Promise<void>;
}

export class TappedBroker extends BrokerDecorator {
	private readonly tappedRetention: RetentionSweep;

	constructor(
		inner: Broker,
		private readonly taps: BrokerTaps,
	) {
		super(inner);
		this.tappedRetention = new TappedRetention(inner.retention, taps);
	}

	override get retention(): RetentionSweep {
		return this.tappedRetention;
	}

	override publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		const send = () => super.publish(topic, body, eventId);
		return this.taps.publish?.(send) ?? send();
	}

	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		return super.prepare(
			sub,
			terms,
			(message) => {
				const tapped = this.taps.delivered?.(sub, message) ?? message;
				const handle = () => deliver(tapped);

				return this.taps.handling?.(tapped, handle) ?? handle();
			},
			signal,
		);
	}
}
