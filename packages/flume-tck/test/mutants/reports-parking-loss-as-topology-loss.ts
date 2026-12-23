import {
	ConsumerObservation,
	ConsumerOutcome,
	ConsumerState,
	ConsumerTerms,
	ParkingLostError,
	PreparedConsumer,
	Subscription,
	TopologyLostError,
} from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

function relabel<T extends ConsumerState | ConsumerOutcome>(state: T): T {
	if (
		state.status !== "terminal" ||
		state.reason !== "lost" ||
		!(state.cause instanceof ParkingLostError)
	)
		return state;

	return {
		...state,
		cause: new TopologyLostError({
			lost: ["messages"],
			cause: state.cause.cause,
		}),
	};
}

export class ReportsParkingLossAsTopologyLoss extends BrokerDecorator {
	override async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.inner.prepare(sub, terms, deliver, signal);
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
