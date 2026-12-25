import { EventEmitter, once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { Timers } from "../src/timers";
import { FakeTicker } from "./fake-ticker";

export class FakeTimers implements Timers {
	private readonly RETRY_JITTER = 1.5;
	private readonly pauses = new Map<() => void, number>();
	private readonly tickers: FakeTicker[] = [];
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
		await this.pause(ms * this.RETRY_JITTER, signal);
	}

	async pauseForIO() {
		await setImmediate();
	}

	ticker() {
		const ticker = new FakeTicker();
		this.tickers.push(ticker);

		return ticker;
	}

	now() {
		return 0;
	}

	get running() {
		return [
			...this.pauses.values(),
			...this.tickers.filter((ticker) => ticker.isRunning),
		];
	}

	tick() {
		for (const ticker of this.tickers) ticker.tick();
	}

	async untilPausedBeforeRetry(ms: number) {
		await this.untilPaused(ms * this.RETRY_JITTER);
	}

	async elapseBeforeRetry(ms: number) {
		await this.elapse(ms * this.RETRY_JITTER);
	}

	async untilPaused(ms: number, times = 1) {
		while (this.pausesOf(ms).length < times) await once(this.events, "paused");
	}

	/** Ends the pauses of `ms`, once there are `times` of them. */
	async elapse(ms: number, times = 1) {
		await this.untilPaused(ms, times);

		for (const [end] of this.pausesOf(ms)) end();
	}

	/** Ends the pauses that last up to `ms`. */
	advance(ms: number) {
		for (const [end, length] of this.pauses) {
			if (length <= ms) end();
		}
	}

	private pausesOf(ms: number) {
		return Array.from(this.pauses).filter(([, length]) => length === ms);
	}
}
