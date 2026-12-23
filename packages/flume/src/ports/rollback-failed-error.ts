export class RollbackFailedError extends AggregateError {
	readonly failure: unknown;
	readonly rollback: unknown;

	constructor(props: {
		readonly failure: unknown;
		readonly rollback: unknown;
	}) {
		super(
			[props.failure, props.rollback],
			"the call failed, and undoing what it had done failed too",
			{ cause: props.failure },
		);
		this.name = "RollbackFailedError";
		this.failure = props.failure;
		this.rollback = props.rollback;
	}
}
