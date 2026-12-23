import { Clock, Flume, PublishRefusedError } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { MEMORY_READ_INTERVAL_MS } from "../../src/redis-memory-guard";

const READ_AND_EMIT_MS = 500;

export const REFUSAL_WITHIN_MS = MEMORY_READ_INTERVAL_MS + READ_AND_EMIT_MS;

export function refusal(emit: Promise<void>): Promise<unknown> {
	return emit.then(
		() => "stored",
		(error: unknown) =>
			error instanceof PublishRefusedError ? error.reason : error,
	);
}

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
