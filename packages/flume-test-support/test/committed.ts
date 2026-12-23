import { LedgerDestination } from "../src/ledger-destination";
import { LedgerObservation } from "../src/ledger-evidence";
import { ORDER } from "./ledger-harness";

export function committed(
	destination: LedgerDestination,
	key = ORDER,
	recordId = "commit-1",
): LedgerObservation {
	return { kind: "effect", destination, key, recordId };
}
