import { Ticker } from "@joaofnds/throughput";

export class FakeTicker implements Ticker {
	private onTick?: () => void;

	start(fn: () => void) {
		this.onTick = fn;
	}

	stop() {
		this.onTick = undefined;
	}

	tick() {
		this.onTick?.();
	}

	get isRunning() {
		return this.onTick !== undefined;
	}
}
