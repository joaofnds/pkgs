import {
	type Consumer,
	type ConsumerTerms,
	type DeliveredMessage,
	type PreparedConsumer,
	Subscription,
} from "../index";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";

export class CapturingConsumer implements Consumer {
	readonly delivered: FakeDeliveredMessage[] = [];

	constructor(private readonly inner: Consumer) {}

	prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			terms,
			(msg) => {
				if (msg instanceof FakeDeliveredMessage) this.delivered.push(msg);

				return deliver(msg);
			},
			signal,
		);
	}
}
