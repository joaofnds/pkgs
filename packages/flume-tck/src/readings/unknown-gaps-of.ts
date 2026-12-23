import { Flume } from "@joaofnds/flume";

export interface UnknownGaps {
	readonly subscription: string;
	readonly count: number;
}

export function unknownGapsOf(app: Flume): UnknownGaps[] {
	return app
		.status()
		.gaps.filter(({ unknown }) => unknown.count > 0)
		.map(({ subscription, unknown }) => ({
			subscription,
			count: unknown.count,
		}))
		.toSorted((a, b) => a.subscription.localeCompare(b.subscription));
}
