export async function disposeInTurn(
	...resources: readonly AsyncDisposable[]
): Promise<void> {
	await using disposing = new AsyncDisposableStack();

	for (const resource of resources.toReversed()) disposing.use(resource);
}
