import { Ticker } from "../src";

export class FakeTicker implements Ticker {
	private state: "stopped" | "running" = "stopped";
	private fn: (() => void) | undefined;

	start(fn: () => void, _interval: number): void {
		this.fn = fn;
		this.state = "running";
	}

	stop(): void {
		this.state = "stopped";
	}

	tick() {
		if (!this.fn) {
			throw new Error("ticker has not started");
		}

		this.fn();
	}

	isRunning() {
		return this.state === "running";
	}

	isStopped() {
		return this.state === "stopped";
	}
}
