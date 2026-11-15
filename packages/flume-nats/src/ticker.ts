export type CancelTicks = () => void;

export interface Ticker {
	every(intervalMs: number, tick: () => void): CancelTicks;
}

export class SystemTicker implements Ticker {
	every(intervalMs: number, tick: () => void): CancelTicks {
		const timer = setInterval(tick, intervalMs);
		return () => clearInterval(timer);
	}
}
