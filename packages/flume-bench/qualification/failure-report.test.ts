import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { disposalFailure } from "./disposal-failure";
import { describeFailure } from "./failure-report";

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
