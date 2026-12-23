import {
	ConsumerObservation,
	ConsumerOutcome,
	ConsumerState,
} from "../ports/consumer-observation";
import { TopologyEndReason } from "./topology-end";

const RUNNING: ConsumerState = Object.freeze({ status: "running" });
const RETIRED: ConsumerOutcome = Object.freeze({
	status: "terminal",
	reason: "retired",
});

export class LossCheckedObservation implements ConsumerObservation {
	readonly terminal: Promise<ConsumerOutcome>;
	private checked?: Promise<ConsumerOutcome>;
	private settled?: ConsumerOutcome;

	constructor(
		private readonly observed: ConsumerObservation,
		private readonly endingOf: () => Promise<TopologyEndReason>,
	) {
		this.terminal = observed.terminal.then((outcome) => this.check(outcome));
	}

	get state(): ConsumerState {
		const state = this.observed.state;
		if (!isLoss(state)) return state;

		return this.settled ?? RUNNING;
	}

	observeTerminal(listener: (outcome: ConsumerOutcome) => void): () => void {
		let attached = true;
		const detach = this.observed.observeTerminal((outcome) => {
			void this.check(outcome).then((checked) => {
				if (attached) listener(checked);
			});
		});

		return () => {
			attached = false;
			detach();
		};
	}

	observeReadFailures(listener: (cause: unknown) => void): void {
		this.observed.observeReadFailures(listener);
	}

	observeSweepFailures(listener: (cause: unknown) => void): void {
		this.observed.observeSweepFailures(listener);
	}

	private check(outcome: ConsumerOutcome): Promise<ConsumerOutcome> {
		if (!isLoss(outcome)) return Promise.resolve(outcome);

		this.checked ??= this.endingOf().then((reason) => {
			this.settled = reason === "retired" ? RETIRED : outcome;
			return this.settled;
		});

		return this.checked;
	}
}

function isLoss(state: ConsumerState): boolean {
	return state.status === "terminal" && state.reason === "lost";
}
