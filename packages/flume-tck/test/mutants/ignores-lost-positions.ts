import { ConsumerOutcome, ConsumerState } from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";
import {
	ConsumerObservation,
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";

import { isLoss } from "../is-loss";

export class IgnoresLostPositions extends BrokerDecorator {
	override async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.inner.prepare(sub, terms, deliver, signal);
		const inner = prepared.lifetime;
		const lifetime: ConsumerObservation = {
			get state(): ConsumerState {
				return isLoss(inner.state) ? { status: "running" } : inner.state;
			},
			ended: inner.ended.then((outcome) =>
				isLoss(outcome) ? new Promise<ConsumerOutcome>(() => {}) : outcome,
			),
			observeEnd: (listener) =>
				inner.observeEnd((outcome) => {
					if (!isLoss(outcome)) listener(outcome);
				}),
			observeReadFailures: (listener) => inner.observeReadFailures(listener),
			observeSweepFailures: (listener) => inner.observeSweepFailures(listener),
		};

		return {
			lifetime,
			activate: () => prepared.activate(),
			stop: () => prepared.stop(),
		};
	}
}
