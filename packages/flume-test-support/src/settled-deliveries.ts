import { Clock } from "@joaofnds/flume";
import { DeliveryLedger } from "./delivery-ledger";
import { LedgerDestination } from "./ledger-destination";
import { PendingDeliveries } from "./pending-deliveries";
import { pollUntil } from "./poll-until";
import { QUIET_MS } from "./quiet-window";

export interface SettlementWait {
	readonly pending: PendingDeliveries;
	readonly destinations: readonly LedgerDestination[];
	readonly withinMs: number;
	readonly clock: Clock;
}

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

export async function everythingSettled({
	ledger,
	...wait
}: SettlementWait & { readonly ledger: DeliveryLedger }): Promise<void> {
	await ledger.verify({ within: wait.withinMs });
	await nothingPending(wait);
	await ledger.verify({ within: wait.withinMs, quietFor: QUIET_MS });
}
