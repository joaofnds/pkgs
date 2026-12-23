export function outcomeOf(work: Promise<unknown>): Promise<unknown> {
	return work.catch((cause: unknown) => cause);
}
