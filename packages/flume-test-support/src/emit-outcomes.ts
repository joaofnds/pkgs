import { PublishRefusedError, PublishUnknownError } from "@joaofnds/flume";

export async function outcomeOf(emit: Promise<void>): Promise<string> {
	try {
		await emit;

		return "stored";
	} catch (error) {
		if (error instanceof PublishRefusedError) return error.reason;

		if (error instanceof PublishUnknownError) return `unknown ${error.reason}`;

		throw error;
	}
}

export function tally(
	outcomes: readonly string[],
	counted: Readonly<Record<string, number>> = {},
): Record<string, number> {
	const counts = { ...counted };

	for (const outcome of outcomes) counts[outcome] = (counts[outcome] ?? 0) + 1;

	return counts;
}
