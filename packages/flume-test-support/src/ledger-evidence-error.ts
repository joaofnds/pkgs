import { destinationLabel, LedgerDestination } from "./ledger-destination";

export type LedgerEvidenceProblem =
	| "evidence-for-failed-publish"
	| "multiple-effects"
	| "repeated-delivery"
	| "multiple-parked-records"
	| "effect-and-parking"
	| "misrouted"
	| "foreign-instance"
	| "unreadable-delivery"
	| "unsettled-outcome"
	| "no-entitlement";

export interface LedgerEvidenceFailure {
	readonly destination: LedgerDestination;
	readonly key: string;
	readonly problem: LedgerEvidenceProblem;
}

export class LedgerEvidenceError extends Error {
	readonly destination: LedgerDestination;
	readonly key: string;
	readonly problem: LedgerEvidenceProblem;

	constructor(props: LedgerEvidenceFailure, options?: ErrorOptions) {
		super(
			`${destinationLabel(props.destination)}, key ${props.key}: ${props.problem}`,
			options,
		);
		this.name = "LedgerEvidenceError";
		this.destination = props.destination;
		this.key = props.key;
		this.problem = props.problem;
	}
}
