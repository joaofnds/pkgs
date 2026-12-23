import { Clock } from "@joaofnds/flume";
import { DeliveryLedger } from "./delivery-ledger";
import { LedgerDestination } from "./ledger-destination";
import { PendingDeliveries } from "./pending-deliveries";
import { pollUntil } from "./poll-until";
import { QUIET_MS } from "./quiet-window";

export interface SettlementWait {
	readonly pending: PendingDeliveries;
	readonly settleWithinMs: number;
	readonly clock: Clock;
}

export function nothingPending(
	{ pending, settleWithinMs, clock }: SettlementWait,
	destinations: readonly LedgerDestination[],
): Promise<void> {
	return pollUntil(
		"the broker holds no delivery pending",
		async () => {
			const counts = await Promise.all(
				destinations.map((destination) => pending.count(destination)),
			);

			return counts.every((count) => count === 0);
		},
		settleWithinMs,
		clock,
	);
}

export async function everythingSettled(
	ledger: DeliveryLedger,
	wait: SettlementWait,
	destinations: readonly LedgerDestination[],
): Promise<void> {
	const { settleWithinMs } = wait;

	await ledger.verify({ within: settleWithinMs });
	await nothingPending(wait, destinations);
	await ledger.verify({ within: settleWithinMs, quietFor: QUIET_MS });
}
