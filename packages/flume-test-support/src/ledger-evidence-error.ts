import { destinationLabel, LedgerDestination } from "./ledger-destination";

export class LedgerEvidenceError extends Error {
	constructor(
		readonly destination: LedgerDestination,
		readonly key: string,
		readonly reason: string,
	) {
		super(`${destinationLabel(destination)}, key ${key}: ${reason}`);
		this.name = "LedgerEvidenceError";
	}
}
