import {
	Broker,
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";
import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";
import { isLoss } from "../is-loss";

export class StarvesRestoredPositions extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly lost: Set<string>,
	) {
		super(inner);
	}

	override async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const restored = this.lost.has(sub.key());
		const prepared = await this.inner.prepare(
			sub,
			terms,
			restored ? async () => {} : deliver,
			signal,
		);

		prepared.lifetime.observeTerminal((outcome) => {
			if (isLoss(outcome)) this.lost.add(sub.key());
		});

		return prepared;
	}
}
