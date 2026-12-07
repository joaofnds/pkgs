export class StopFailedError extends AggregateError {
	constructor(errors: readonly unknown[]) {
		super(errors, `stopping failed in ${errors.length} ways`);
		this.name = "StopFailedError";
	}
}
