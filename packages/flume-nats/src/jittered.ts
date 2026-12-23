import { Random } from "@joaofnds/flume";

/** A delay of `delayMs` to twice that, so the instances one fault met together do not all send again together. */
export function jittered(delayMs: number, random: Random): number {
	return Math.ceil(delayMs * (1 + random.fraction()));
}
