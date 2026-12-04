export class StartRollbackFailedError extends AggregateError {
	readonly failure: unknown;
	readonly rollback: unknown;

	constructor(props: { failure: unknown; rollback: unknown }) {
		super(
			[props.failure, props.rollback],
			"start failed and closing the broker it opened failed too",
			{ cause: props.failure },
		);
		this.name = "StartRollbackFailedError";
		this.failure = props.failure;
		this.rollback = props.rollback;
	}
}
