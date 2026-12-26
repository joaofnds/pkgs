import { Clock } from "./clock";
import { MonotonicClock } from "./monotonic-clock";

export interface ThroughputOptions {
	/** How many probes the window holds. */
	readonly probeSize: number;
	/** How long a probe counts hits, in milliseconds. */
	readonly probeInterval: number;
	readonly clock?: Clock;
}

interface Probe {
	readonly index: number;
	hits: number;
}

/**
 * Counts hits in probes of one length and reports the rate of the last
 * `probeSize` that ended. A probe that still runs is left out, so a rate climbs for
 * one window before it settles.
 */
export class Throughput {
	private readonly probeSize: number;
	private readonly probeInterval: number;
	private readonly clock: Clock;
	private readonly probes: Probe[];

	constructor(options: ThroughputOptions) {
		if (!Number.isInteger(options.probeSize) || options.probeSize < 1) {
			throw new RangeError(
				`probeSize must be a whole number above 0, got ${options.probeSize}`,
			);
		}

		if (!Number.isFinite(options.probeInterval) || options.probeInterval <= 0) {
			throw new RangeError(
				`probeInterval must be a finite number above 0, got ${options.probeInterval}`,
			);
		}

		this.probeSize = options.probeSize;
		this.probeInterval = options.probeInterval;
		this.clock = options.clock ?? new MonotonicClock();
		this.probes = Array.from({ length: options.probeSize + 1 }, () => ({
			index: Number.NEGATIVE_INFINITY,
			hits: 0,
		}));
	}

	hit() {
		const running = this.runningProbe();
		const slot = running % this.probes.length;

		if (this.probes[slot].index === running) {
			this.probes[slot].hits++;
		} else {
			this.probes[slot] = { index: running, hits: 1 };
		}
	}

	perProbe() {
		return this.per(this.probeInterval);
	}

	perMillisecond() {
		return this.per(1);
	}

	perSecond() {
		return this.per(1000);
	}

	perMinute() {
		return this.per(60 * 1000);
	}

	perHour() {
		return this.per(60 * 60 * 1000);
	}

	private per(ms: number) {
		return (this.hitsInWindow() * ms) / (this.probeSize * this.probeInterval);
	}

	private hitsInWindow() {
		const running = this.runningProbe();

		return this.probes
			.filter(
				({ index }) => index >= running - this.probeSize && index < running,
			)
			.reduce((sum, { hits }) => sum + hits, 0);
	}

	private runningProbe() {
		return Math.floor(this.clock.now() / this.probeInterval);
	}
}
