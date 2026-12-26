import {
	Bytes,
	DeliveryMode,
	EventId,
	PublishUnknownError,
	Topic,
} from "@joaofnds/flume";
import {
	Broker,
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";
import { FakeBroker } from "@joaofnds/flume/testing";

import { BrokerDecorator, Deliver } from "../src/broker-decorator";

export class LosingOnePublish extends BrokerDecorator {
	private readonly healthy: FakeBroker;
	private readonly losing: () => boolean;
	private broadcast?: Subscription;
	private lost = false;

	constructor(
		inner: Broker,
		{
			healthy,
			losing,
		}: { readonly healthy: FakeBroker; readonly losing: () => boolean },
	) {
		super(inner);
		this.healthy = healthy;
		this.losing = losing;
	}

	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		if (sub.delivery === DeliveryMode.Broadcast) this.broadcast = sub;
		return this.inner.prepare(sub, terms, deliver, signal);
	}

	override async publish(
		topic: Topic,
		body: Bytes,
		eventId: EventId,
	): Promise<void> {
		if (this.lost || !this.broadcast || !this.losing()) {
			return this.inner.publish(topic, body, eventId);
		}

		this.lost = true;
		await this.healthy.deliverFresh(this.broadcast, { id: "lost", body });

		throw new PublishUnknownError("deadline", { topic, eventId });
	}
}
