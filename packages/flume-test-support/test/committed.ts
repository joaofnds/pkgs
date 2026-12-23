import { LedgerObservation } from "../src/delivery-ledger";
import { LedgerDestination } from "../src/ledger-destination";

export function committed(
	destination: LedgerDestination,
	key = "order-1",
	recordId = "commit-1",
): LedgerObservation {
	return { kind: "effect", destination, key, recordId };
}
