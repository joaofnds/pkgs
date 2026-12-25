import { describeFailure } from "../ports/describe-failure";

export class StopFailedError extends AggregateError {
	constructor(errors: readonly unknown[]) {
		super(errors, `stopping failed: ${errors.map(describeFailure).join("; ")}`);
		this.name = "StopFailedError";
	}
}
