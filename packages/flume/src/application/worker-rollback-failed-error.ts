export class WorkerRollbackFailedError extends AggregateError {
	readonly failure: unknown;
	readonly rollback: unknown;

	constructor(props: { failure: unknown; rollback: unknown }) {
		super(
			[props.failure, props.rollback],
			"worker startup and its rollback failed",
			{
				cause: props.failure,
			},
		);
		this.name = "WorkerRollbackFailedError";
		this.failure = props.failure;
		this.rollback = props.rollback;
	}
}
