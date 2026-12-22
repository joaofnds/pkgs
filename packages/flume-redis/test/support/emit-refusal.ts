import { Clock, Flume, PublishRefusedError } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";

/** What became of an emit: "stored", the reason the broker refused it, or the error it failed with. */
export function refusal(emit: Promise<void>): Promise<unknown> {
	return emit.then(
		() => "stored",
		(error: unknown) =>
			error instanceof PublishRefusedError ? error.reason : error,
	);
}

/** Emits until one is refused with `reason`, and returns how long that took. */
export async function refusedWithin(
	flume: Flume,
	{ topic, reason }: { readonly topic: string; readonly reason: string },
	clock: Clock,
): Promise<number> {
	const startedAt = clock.monotonicNow();
	await pollUntil(
		`an emit refuses with reason ${reason}`,
		async () => (await refusal(flume.emit(topic, 1))) === reason,
		5_000,
		clock,
	);
	return clock.monotonicNow() - startedAt;
}
