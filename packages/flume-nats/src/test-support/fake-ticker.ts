import { CancelTicks, Ticker } from "../ticker";

export class FakeTicker implements Ticker {
	private readonly ticks = new Set<() => void>();
	readonly intervals: number[] = [];

	get running(): number {
		return this.ticks.size;
	}

	every(intervalMs: number, tick: () => void): CancelTicks {
		const entry = () => tick();
		this.ticks.add(entry);
		this.intervals.push(intervalMs);
		return () => this.ticks.delete(entry);
	}

	tick(times = 1): void {
		for (let i = 0; i < times; i += 1) {
			for (const entry of [...this.ticks]) entry();
		}
	}
}
