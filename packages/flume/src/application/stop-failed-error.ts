export class StopFailedError extends AggregateError {
	readonly worker: unknown;
	readonly close: unknown;

	constructor(props: { worker: unknown; close: unknown }) {
		super(
			[props.worker, props.close],
			"stopping the consumers failed and closing the broker failed too",
			{ cause: props.worker },
		);
		this.name = "StopFailedError";
		this.worker = props.worker;
		this.close = props.close;
	}
}
