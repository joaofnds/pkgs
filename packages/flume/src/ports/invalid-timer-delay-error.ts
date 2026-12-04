export class InvalidTimerDelayError extends RangeError {
	constructor(
		readonly delayMs: number,
		readonly maximumMs: number,
	) {
		super(`timer delay ${delayMs} is not an integer from 0 to ${maximumMs} ms`);
		this.name = "InvalidTimerDelayError";
	}
}
