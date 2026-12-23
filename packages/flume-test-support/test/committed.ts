import { LedgerDestination } from "../src/ledger-destination";
import { LedgerObservation } from "../src/ledger-evidence";

export function committed(
	destination: LedgerDestination,
	key = "order-1",
	recordId = "commit-1",
): LedgerObservation {
	return { kind: "effect", destination, key, recordId };
}
