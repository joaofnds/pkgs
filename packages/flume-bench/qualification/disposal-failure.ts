import assert from "node:assert/strict";

export async function disposalFailure(
	refusals: readonly string[],
): Promise<unknown> {
	const cleanup = new AsyncDisposableStack();

	for (const refusal of refusals)
		cleanup.defer(() => {
			throw new Error(refusal);
		});

	return cleanup.disposeAsync().then(
		() => assert.fail("disposal succeeded"),
		(error: unknown) => error,
	);
}
