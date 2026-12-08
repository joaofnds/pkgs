import { LedgerInstance } from "./delivery-ledger";
import { LedgerDestination } from "./ledger-destination";

/** How many gaps of unknown size the instance reports for the destination, one for each time it recreated a position the broker removed. */
export function unknownGapsOf(
	app: LedgerInstance,
	destination: LedgerDestination,
): number {
	return app.flume
		.status()
		.gaps.filter(
			(gap) =>
				gap.topic === destination.topic &&
				gap.namespace === destination.namespace &&
				gap.subscription === destination.subscription,
		)
		.reduce((total, gap) => total + gap.unknown.count, 0);
}
