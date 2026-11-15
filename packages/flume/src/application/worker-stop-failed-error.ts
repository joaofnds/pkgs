export class WorkerStopFailedError extends AggregateError {
	constructor(errors: readonly unknown[]) {
		super(errors, `${errors.length} consumer(s) failed to stop`);
		this.name = "WorkerStopFailedError";
	}
}
