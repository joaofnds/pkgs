const assert = require("node:assert/strict");
const { join, resolve } = require("node:path");
const { describe, test } = require("node:test");
const { typeErrorsIn } = require("./readme-examples/type-errors-in.cjs");

const packagesRoot = resolve(__dirname, "../packages");

describe("README examples", () => {
	for (const library of ["flume", "flume-redis", "flume-nats"]) {
		test(`read together, ${library}'s compile as one program`, () => {
			assert.deepEqual(
				typeErrorsIn(join(packagesRoot, library, "README.md")),
				[],
			);
		});
	}
});
