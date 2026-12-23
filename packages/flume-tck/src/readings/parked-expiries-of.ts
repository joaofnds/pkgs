import { Flume } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";

export function parkedExpiriesOf(app: Flume, probe: FakeProbe) {
	return {
		status: app
			.status()
			.gaps.map(({ subscription, unknown, parkedUnknown }) => ({
				subscription,
				unknown: unknown.count,
				parkedUnknown: parkedUnknown.count,
			})),
		expired: probe.parkedExpiredCalls.map(({ subscription, count, bound }) => ({
			subscription,
			count,
			bound,
		})),
		gaps: probe.gapCalls.length,
	};
}
