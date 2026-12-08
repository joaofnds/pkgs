import { Clock } from "@joaofnds/flume";

const SAMPLE_INTERVAL_MS = 5;

/** Reads whether the instance is connected every few milliseconds until stopped, keeping each value it changed to. */
export class ConnectedWatch {
	private readonly states: boolean[] = [];
	private cancel: () => void = () => {};

	constructor(
		private readonly connected: () => boolean,
		private readonly clock: Clock,
	) {
		this.sample();
	}

	/** Stops reading and returns each value read, in the order it changed. */
	stop(): readonly boolean[] {
		this.cancel();
		return [...this.states];
	}

	private sample(): void {
		const state = this.connected();
		if (this.states.at(-1) !== state) this.states.push(state);

		this.cancel = this.clock.after(SAMPLE_INTERVAL_MS, () => this.sample());
	}
}
