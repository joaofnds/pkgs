import {
	ConsumerObservation,
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";
import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";

export class ReportsReadsItsStopCuts extends BrokerDecorator {
	override async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.inner.prepare(sub, terms, deliver, signal);
		const inner = prepared.lifetime;
		const listeners: ((cause: unknown) => void)[] = [];
		const lifetime: ConsumerObservation = {
			get state() {
				return inner.state;
			},
			ended: inner.ended,
			observeEnd: (listener) => inner.observeEnd(listener),
			observeReadFailures: (listener) => {
				listeners.push(listener);
				inner.observeReadFailures(listener);
			},
			observeSweepFailures: (listener) => inner.observeSweepFailures(listener),
		};

		return {
			lifetime,
			activate: () => prepared.activate(),
			stop: async () => {
				for (const listener of listeners) listener(new Error("read cut off"));

				await prepared.stop();
			},
		};
	}
}
