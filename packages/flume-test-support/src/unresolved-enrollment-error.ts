import { destinationLabel, LedgerDestination } from "./ledger-destination";

export class UnresolvedEnrollmentError extends Error {
	constructor(readonly destination: LedgerDestination) {
		super(
			`${destinationLabel(destination)} cannot enroll while a publish to its topic is unresolved`,
		);
		this.name = "UnresolvedEnrollmentError";
	}
}
