export interface Timers {
	/** Settles after `ms`, or as soon as `signal` aborts. */
	pause(ms: number, signal: AbortSignal): Promise<void>;
}
