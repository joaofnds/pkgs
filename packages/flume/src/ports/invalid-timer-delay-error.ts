export class InvalidTimerDelayError extends RangeError {
	readonly delayMs: number;
	readonly maximumMs: number;

	constructor(props: { delayMs: number; maximumMs: number }) {
		super(
			`timer delay ${props.delayMs} is not an integer from 0 to ${props.maximumMs} ms`,
		);
		this.name = "InvalidTimerDelayError";
		this.delayMs = props.delayMs;
		this.maximumMs = props.maximumMs;
	}
}
