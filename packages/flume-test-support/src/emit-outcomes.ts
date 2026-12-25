import { PublishRefusedError, PublishUnknownError } from "@joaofnds/flume";

export async function outcomeOf(emit: Promise<unknown>): Promise<string> {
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

	for (const outcome of outcomes) {
		const count = counts[outcome];
		counts[outcome] = count === undefined ? 1 : count + 1;
	}

	return counts;
}
