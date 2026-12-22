import { LedgerDestination } from "./ledger-destination";

/** Reads the broker apart from flume, which may take for settled what the broker does not. */
export interface PendingDeliveries {
	/** How many of the destination's deliveries the broker holds pending. */
	count(destination: LedgerDestination): Promise<number>;
}
