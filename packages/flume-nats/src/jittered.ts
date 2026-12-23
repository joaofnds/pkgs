import { Random } from "@joaofnds/flume";

export function jittered(delayMs: number, random: Random): number {
	return delayMs * (1 + random.fraction());
}
