export function settlementOf(work: Promise<unknown>): () => boolean {
	let settled = false;
	const settle = () => {
		settled = true;
	};

	work.then(settle, settle);

	return () => settled;
}
