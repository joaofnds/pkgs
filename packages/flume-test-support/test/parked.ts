import { LedgerObservation } from "../src/delivery-ledger";
import { LedgerDestination } from "../src/ledger-destination";

export function parked(
	destination: LedgerDestination,
	recordId = "parked-1",
): LedgerObservation {
	return { kind: "parking", destination, key: "order-1", recordId };
}
