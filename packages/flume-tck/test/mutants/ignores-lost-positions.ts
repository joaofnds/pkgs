import {
	ConsumerObservation,
	ConsumerOutcome,
	ConsumerState,
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";

function isLoss(state: ConsumerState): boolean {
	return state.status === "terminal" && state.reason === "lost";
}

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
			terminal: inner.terminal.then((outcome) =>
				isLoss(outcome) ? new Promise<ConsumerOutcome>(() => {}) : outcome,
			),
			observeTerminal: (listener) =>
				inner.observeTerminal((outcome) => {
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
