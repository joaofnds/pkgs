import { Clock } from "@joaofnds/flume";

const SAMPLE_INTERVAL_MS = 5;

export class ConnectedWatch {
	private readonly states: boolean[] = [];
	private cancel: () => void = () => {};

	constructor(
		private readonly connected: () => boolean,
		private readonly clock: Clock,
	) {
		this.sample();
	}

	stop(): readonly boolean[] {
		this.cancel();
		return Array.from(this.states);
	}

	private sample(): void {
		const state = this.connected();
		if (this.states.at(-1) !== state) this.states.push(state);

		this.cancel = this.clock.after(SAMPLE_INTERVAL_MS, () => this.sample());
	}
}
