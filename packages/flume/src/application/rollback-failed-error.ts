export class RollbackFailedError extends AggregateError {
	readonly failure: unknown;
	readonly rollback: unknown;

	constructor(props: { failure: unknown; rollback: unknown }) {
		super(
			[props.failure, props.rollback],
			"the call failed and closing the broker it opened failed too",
			{ cause: props.failure },
		);
		this.name = "RollbackFailedError";
		this.failure = props.failure;
		this.rollback = props.rollback;
	}
}
