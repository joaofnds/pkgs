import { LedgerDestination } from "../src/ledger-destination";
import { LedgerObservation } from "../src/ledger-evidence";
import { ORDER } from "./ledger-harness";

export function committed(
	destination: LedgerDestination,
	{
		key = ORDER,
		recordId = "commit-1",
	}: { readonly key?: string; readonly recordId?: string } = {},
): LedgerObservation {
	return { kind: "effect", destination, key, recordId };
}
