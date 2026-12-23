export function failingFromSecondRead(
	failure: unknown,
): () => Promise<boolean> {
	let read = false;

	return async () => {
		if (read) throw failure;

		read = true;

		return false;
	};
}
