import { LedgerDestination } from "./ledger-destination";

/** What a fault may cost the events it meets, beyond the repeat of each delivery it met unsettled. */
export interface LedgerFault {
	/** Whether the broker may lose an event it had not confirmed, as a primary that dies before its replica holds the event does. An event the broker holds no longer is then owed to no subscription, even after one handled it, so its topic must keep what its subscriptions acknowledged. */
	readonly losesUnconfirmed?: boolean;
	/** Whether the broker that serves once the fault is over holds an event delivered before it as settled. By default it holds every settlement it confirmed. */
	readonly holdsSettled?: (
		destination: LedgerDestination,
		key: string,
	) => boolean;
}
