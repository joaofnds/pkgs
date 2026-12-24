import { EventEmitter, once } from "node:events";
import { Timers } from "../src/timers";

export class FakeTimers implements Timers {
	private readonly pauses = new Map<() => void, number>();
	private readonly events = new EventEmitter();

	async pause(ms: number, signal: AbortSignal) {
		if (signal.aborted) return;

		const { promise, resolve } = Promise.withResolvers<void>();
		const end = () => {
			this.pauses.delete(end);
			resolve();
		};
		this.pauses.set(end, ms);
		signal.addEventListener("abort", end, { once: true });
		this.events.emit("paused");

		await promise.finally(() => signal.removeEventListener("abort", end));
	}

	async pauseBeforeRetry(ms: number, signal: AbortSignal) {
		await this.pause(ms, signal);
	}

	get running() {
		return [...this.pauses.values()];
	}

	async untilPaused(ms: number, times = 1) {
		while (this.pausesOf(ms).length < times) await once(this.events, "paused");
	}

	/** Ends the pauses of `ms`, once there are `times` of them. */
	async elapse(ms: number, times = 1) {
		await this.untilPaused(ms, times);

		for (const [end] of this.pausesOf(ms)) end();
	}

	private pausesOf(ms: number) {
		return [...this.pauses].filter(([, length]) => length === ms);
	}
}
