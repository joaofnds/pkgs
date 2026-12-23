import { LedgerDestination } from "./ledger-destination";

export interface PendingDeliveries {
	count(destination: LedgerDestination): Promise<number>;
}
