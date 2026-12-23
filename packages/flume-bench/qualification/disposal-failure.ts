import assert from "node:assert/strict";

export async function disposalFailure() {
	const cleanup = new AsyncDisposableStack();

	cleanup.defer(() => {
		throw new Error("fixture close refused");
	});
	cleanup.defer(() => {
		throw new Error("oracle close refused");
	});
	cleanup.defer(() => {
		throw new Error("fleet close refused");
	});

	return cleanup.disposeAsync().then(
		() => assert.fail("disposal succeeded"),
		(error: unknown) => error,
	);
}
