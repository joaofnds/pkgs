import { Flume } from "@joaofnds/flume";

export function lostParkingsOf(app: Flume, subscription: string): number {
	const gaps = app
		.status()
		.gaps.find((entry) => entry.subscription === subscription);

	return gaps?.parkedUnknown.count ?? 0;
}
