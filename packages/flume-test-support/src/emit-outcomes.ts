import { PublishRefusedError } from "@joaofnds/flume";

export function outcomeOf(emit: Promise<void>): Promise<string> {
	return emit.then(
		() => "stored",
		(error: unknown) =>
			error instanceof PublishRefusedError ? error.reason : String(error),
	);
}

/** How often each outcome came, added to what `counted` holds. */
export function tally(
	outcomes: readonly string[],
	counted: Readonly<Record<string, number>> = {},
): Record<string, number> {
	const counts = { ...counted };
	for (const outcome of outcomes) counts[outcome] = (counts[outcome] ?? 0) + 1;
	return counts;
}
