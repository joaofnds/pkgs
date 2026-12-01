import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { describeFailure } from "./failure-report";

async function disposalFailure() {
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

describe("describeFailure", () => {
	test("names every error a disposal failure carries", async () => {
		const failure = await disposalFailure();

		const report = describeFailure(failure);

		assert.match(report, /fixture close refused/);
		assert.match(report, /oracle close refused/);
		assert.match(report, /fleet close refused/);
	});

	test("reports an ordinary error with its message", () => {
		const report = describeFailure(new Error("broker unreachable"));

		assert.match(report, /Error: broker unreachable/);
	});
});
