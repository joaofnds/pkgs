import { LedgerDestination } from "../src/ledger-destination";
import { LedgerObservation } from "../src/ledger-evidence";
import { ORDER } from "./ledger-harness";

export function parked(
	destination: LedgerDestination,
	recordId = "parked-1",
): LedgerObservation {
	return { kind: "parking", destination, key: ORDER, recordId };
}
