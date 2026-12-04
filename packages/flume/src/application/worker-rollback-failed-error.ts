export class WorkerRollbackFailedError extends AggregateError {
	constructor(
		readonly failure: unknown,
		readonly rollback: unknown,
	) {
		super([failure, rollback], "worker startup and its rollback failed", {
			cause: failure,
		});
		this.name = "WorkerRollbackFailedError";
	}
}
