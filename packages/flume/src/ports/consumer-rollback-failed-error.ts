export class ConsumerRollbackFailedError extends AggregateError {
	readonly failure: unknown;
	readonly rollback: unknown;

	constructor(props: { failure: unknown; rollback: unknown }) {
		super(
			[props.failure, props.rollback],
			"consumer activation and its rollback failed",
			{
				cause: props.failure,
			},
		);
		this.name = "ConsumerRollbackFailedError";
		this.failure = props.failure;
		this.rollback = props.rollback;
	}
}
