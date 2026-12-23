import { LedgerDestination } from "./ledger-destination";
import { LedgerInstance } from "./ledger-instance";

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
