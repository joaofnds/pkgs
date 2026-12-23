import { LedgerInstance } from "./delivery-ledger";
import { LedgerDestination } from "./ledger-destination";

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
