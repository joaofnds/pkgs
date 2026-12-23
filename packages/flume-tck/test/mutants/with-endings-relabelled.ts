import {
	ConsumerObservation,
	ConsumerOutcome,
	ConsumerState,
	PreparedConsumer,
} from "@joaofnds/flume";

export function withEndingsRelabelled(
	prepared: PreparedConsumer,
	relabel: <T extends ConsumerState | ConsumerOutcome>(state: T) => T,
): PreparedConsumer {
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
