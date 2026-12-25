import { Clock, Flume } from "@joaofnds/flume";
import { outcomeOf, pollUntil } from "@joaofnds/flume-test-support";

export const REFUSAL_WITHIN_MS = 2_000;

export async function refusedWithin(
	flume: Flume,
	{ topic, reason }: { readonly topic: string; readonly reason: string },
	clock: Clock,
): Promise<number> {
	const startedAt = clock.monotonicNow();

	await pollUntil(
		`an emit refuses with reason ${reason}`,
		async () => {
			const outcome = await outcomeOf(flume.emit(topic, 1));

			return outcome === reason;
		},
		5_000,
		clock,
	);

	return clock.monotonicNow() - startedAt;
}
