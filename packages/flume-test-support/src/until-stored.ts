import { Clock } from "@joaofnds/flume";
import { outcomeOf } from "./emit-outcomes";
import { pollUntil } from "./poll-until";

export function untilStored(
	emit: () => Promise<void>,
	withinMs: number,
	clock: Clock,
): Promise<void> {
	return pollUntil(
		"an emit is stored",
		async () => (await outcomeOf(emit())) === "stored",
		withinMs,
		clock,
	);
}
