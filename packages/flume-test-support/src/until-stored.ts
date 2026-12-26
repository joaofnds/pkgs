import { Clock } from "@joaofnds/flume";

import { outcomeOf } from "./emit-outcomes";
import { pollUntil } from "./poll-until";

export function untilStored(
	emit: () => Promise<unknown>,
	withinMs: number,
	clock: Clock,
): Promise<void> {
	return pollUntil(
		"an emit is stored",
		async () => {
			const outcome = await outcomeOf(emit());
			return outcome === "stored";
		},
		withinMs,
		clock,
	);
}
