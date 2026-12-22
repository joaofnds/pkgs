import { Flume } from "@joaofnds/flume";

/** How many parked messages of `subscription` the instance has counted as expired. */
export function parkedExpired(flume: Flume, subscription: string): number {
	return flume
		.status()
		.gaps.filter((gap) => gap.subscription === subscription)
		.reduce((count, gap) => count + gap.parkedExpired.count, 0);
}
