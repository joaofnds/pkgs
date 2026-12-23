export class InvalidTimerDelayError extends RangeError {
	readonly delayMs: number;
	readonly maximumMs: number;

	constructor(props: { readonly delayMs: number; readonly maximumMs: number }) {
		super(
			`timer delay ${props.delayMs} is not from 0 to ${props.maximumMs} ms`,
		);
		this.name = "InvalidTimerDelayError";
		this.delayMs = props.delayMs;
		this.maximumMs = props.maximumMs;
	}
}
