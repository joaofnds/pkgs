import { FakeProbe } from "@joaofnds/flume/testing";

export function reportedGaps(probe: FakeProbe): unknown[] {
	return probe.gapCalls
		.map(({ subscription, cause, count, bound }) => ({
			subscription,
			cause,
			count,
			bound,
		}))
		.toSorted((a, b) => a.subscription.localeCompare(b.subscription));
}
