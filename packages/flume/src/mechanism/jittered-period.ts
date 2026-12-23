import { Random } from "../ports/random";

export const SHORTEST_PERIOD_SHARE = 0.8;

export function jitteredPeriodMs(random: Random, periodMs: number): number {
	const share =
		SHORTEST_PERIOD_SHARE + (1 - SHORTEST_PERIOD_SHARE) * random.fraction();

	return periodMs * share;
}
