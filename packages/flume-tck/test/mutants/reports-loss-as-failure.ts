import {
	ConsumerObservation,
	ConsumerOutcome,
	ConsumerState,
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

function relabel<T extends ConsumerState | ConsumerOutcome>(state: T): T {
	if (state.status !== "terminal" || state.reason !== "lost") return state;

	return { ...state, reason: "failed" };
}

export class ReportsLossAsFailure extends BrokerDecorator {
	override async prepare(
		sub: Subscription,
		lease: ConsumerTerms,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.inner.prepare(sub, lease, deliver, signal);
		const inner = prepared.lifetime;
		const lifetime: ConsumerObservation = {
			get state() {
				return relabel(inner.state);
			},
			terminal: inner.terminal.then(relabel),
			observeTerminal: (listener) =>
				inner.observeTerminal((outcome) => listener(relabel(outcome))),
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
