export function rejectionOf(work: Promise<unknown>): Promise<unknown> {
	return work.then(
		(value) => {
			throw new Error(`expected a rejection, got ${String(value)}`);
		},
		(reason: unknown) => reason,
	);
}
