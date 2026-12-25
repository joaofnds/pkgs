import { describeFailure } from "./describe-failure";

export class RollbackFailedError extends AggregateError {
	readonly failure: unknown;
	readonly rollback: unknown;

	constructor({
		failure,
		rollback,
	}: {
		readonly failure: unknown;
		readonly rollback: unknown;
	}) {
		super(
			[failure, rollback],
			`the call failed (${describeFailure(failure)}), and undoing what it had done failed too (${describeFailure(rollback)})`,
			{ cause: failure },
		);
		this.name = "RollbackFailedError";
		this.failure = failure;
		this.rollback = rollback;
	}
}
