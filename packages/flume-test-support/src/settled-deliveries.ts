import { Clock } from "@joaofnds/flume";
import { DeliveryLedger } from "./delivery-ledger";
import { LedgerDestination } from "./ledger-destination";
import { PendingDeliveries } from "./pending-deliveries";
import { pollUntil } from "./poll-until";

export interface SettlementWait {
	readonly pending: PendingDeliveries;
	readonly destinations: readonly LedgerDestination[];
	readonly withinMs: number;
	readonly clock: Clock;
}

const QUIET_MS = 1_000;

/** Waits until the broker holds none of the destinations' deliveries pending. */
export function nothingPending({
	pending,
	destinations,
	withinMs,
	clock,
}: SettlementWait): Promise<void> {
	return pollUntil(
		"the broker holds no delivery pending",
		async () => {
			const counts = await Promise.all(
				destinations.map((destination) => pending.count(destination)),
			);
			return counts.every((count) => count === 0);
		},
		withinMs,
		clock,
	);
}

/** Waits until every event the broker stored took effect or was parked, then until the broker holds none of the destinations' deliveries pending, then through a quiet window in which a repeat still fails the run. */
export async function everythingSettled({
	ledger,
	...wait
}: SettlementWait & { readonly ledger: DeliveryLedger }): Promise<void> {
	await ledger.verify({ within: wait.withinMs });
	await nothingPending(wait);
	await ledger.verify({ within: wait.withinMs, quietFor: QUIET_MS });
}
