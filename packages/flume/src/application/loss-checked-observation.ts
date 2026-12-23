import { observeSafely } from "../mechanism/observe-safely";
import {
	ConsumerObservation,
	ConsumerOutcome,
	ConsumerState,
} from "../ports/consumer-observation";
import { isLoss } from "./terminal-failure";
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
	private readonly readFailureListeners = new Set<(cause: unknown) => void>();

	constructor(
		private readonly observed: ConsumerObservation,
		private readonly explain: (
			failed: (cause: unknown) => void,
		) => Promise<TopologyEndReason>,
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
		this.readFailureListeners.add(listener);
		this.observed.observeReadFailures(listener);
	}

	observeSweepFailures(listener: (cause: unknown) => void): void {
		this.observed.observeSweepFailures(listener);
	}

	private check(outcome: ConsumerOutcome): Promise<ConsumerOutcome> {
		if (!isLoss(outcome)) return Promise.resolve(outcome);

		this.checked ??= this.explained(outcome);

		return this.checked;
	}

	private async explained(loss: ConsumerOutcome): Promise<ConsumerOutcome> {
		const reason = await this.explain((cause) => this.readFailed(cause));

		this.settled = reason === "retired" ? RETIRED : loss;

		return this.settled;
	}

	private readFailed(cause: unknown): void {
		for (const listener of this.readFailureListeners)
			observeSafely(() => listener(cause));
	}
}
