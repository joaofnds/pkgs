import { GapCount } from "@joaofnds/flume";

export function atMost(count: number): GapCount {
	return { count, bound: "atMost" };
}
