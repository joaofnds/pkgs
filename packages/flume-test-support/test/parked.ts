import { LedgerDestination } from "../src/ledger-destination";
import { LedgerObservation } from "../src/ledger-evidence";

export function parked(
	destination: LedgerDestination,
	recordId = "parked-1",
): LedgerObservation {
	return { kind: "parking", destination, key: "order-1", recordId };
}
