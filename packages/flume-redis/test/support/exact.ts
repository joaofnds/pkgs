import { GapCount } from "@joaofnds/flume";

export function exact(count: number): GapCount {
	return { count, bound: "exact" };
}
