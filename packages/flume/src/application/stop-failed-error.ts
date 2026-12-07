export class StopFailedError extends AggregateError {
	readonly release: unknown;
	readonly close: unknown;

	constructor(props: { release: unknown; close: unknown }) {
		super(
			[props.release, props.close],
			"releasing the consumers, start attempts and sweeps failed and closing the broker failed too",
			{ cause: props.release },
		);
		this.name = "StopFailedError";
		this.release = props.release;
		this.close = props.close;
	}
}
