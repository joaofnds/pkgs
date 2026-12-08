/** The instance reported a gap, messages its subscriptions will never be delivered, during a run that must lose none. */
export class ReportedGapError extends Error {
	constructor(readonly subscriptions: readonly string[]) {
		super(`subscriptions reported a gap: ${subscriptions.join(", ")}`);
		this.name = "ReportedGapError";
	}
}
