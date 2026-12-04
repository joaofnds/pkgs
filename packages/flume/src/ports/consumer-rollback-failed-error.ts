export class ConsumerRollbackFailedError extends AggregateError {
	constructor(
		readonly failure: unknown,
		readonly rollback: unknown,
	) {
		super([failure, rollback], "consumer activation and its rollback failed", {
			cause: failure,
		});
		this.name = "ConsumerRollbackFailedError";
	}
}
