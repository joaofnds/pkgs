import { Flume } from "@joaofnds/flume";

export function parkedExpired(flume: Flume, subscription: string): number {
	return flume
		.status()
		.gaps.filter((gap) => gap.subscription === subscription)
		.reduce((count, gap) => count + gap.parkedExpired.count, 0);
}
