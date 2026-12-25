import { EventEmitter, once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { Timers } from "../src/timers";
import { FakeTicker } from "./fake-ticker";

interface Pause {
	readonly ms: number;
	readonly endsAt: number;
	end(): void;
}

export class FakeTimers implements Timers {
	private readonly RETRY_JITTER = 1.5;
	private readonly pauses = new Set<Pause>();
	private readonly tickers: FakeTicker[] = [];
	private readonly events = new EventEmitter();
	private time = 0;

	async pause(ms: number, signal: AbortSignal) {
		if (signal.aborted) return;

		const { promise, resolve } = Promise.withResolvers<void>();
		const end = () => {
			this.pauses.delete(pause);
			resolve();
		};
		const pause = { ms, endsAt: this.time + ms, end };
		this.pauses.add(pause);
		signal.addEventListener("abort", end, { once: true });
		this.events.emit("paused");

		await promise.finally(() => signal.removeEventListener("abort", end));
	}

	async pauseBeforeRetry(ms: number, signal: AbortSignal) {
		await this.pause(ms * this.RETRY_JITTER, signal);
	}

	ticker() {
		const ticker = new FakeTicker();
		this.tickers.push(ticker);

		return ticker;
	}

	now() {
		return this.time;
	}

	get running() {
		return [
			...Array.from(this.pauses, (pause) => pause.ms),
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

		for (const pause of this.pausesOf(ms)) pause.end();
	}

	/** Lets `ms` pass, so that each pause ends in its turn. */
	async advance(ms: number) {
		const until = this.time + ms;

		while (true) {
			const next = this.maybeFirstPauseUntil(until);
			if (!next) break;

			this.time = next.endsAt;
			next.end();
			await setImmediate();
		}

		this.time = until;
	}

	/** Lets `ms` pass at once, as it does for a process that is blocked. */
	block(ms: number) {
		this.time += ms;

		for (const pause of this.pauses) {
			if (pause.endsAt <= this.time) pause.end();
		}
	}

	private maybeFirstPauseUntil(time: number) {
		return Array.from(this.pauses)
			.filter((pause) => pause.endsAt <= time)
			.toSorted((a, b) => a.endsAt - b.endsAt)
			.at(0);
	}

	private pausesOf(ms: number) {
		return Array.from(this.pauses).filter((pause) => pause.ms === ms);
	}
}
