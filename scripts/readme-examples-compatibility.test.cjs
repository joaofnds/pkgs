const assert = require("node:assert/strict");
const { join, resolve } = require("node:path");
const { describe, test } = require("node:test");
const { typeErrorsIn } = require("./readme-examples/type-errors-in.cjs");

const packagesRoot = resolve(__dirname, "../packages");

const programs = [
	["flume/README.md", "flume/docs/options.md", "flume/docs/operating.md"],
	["flume/docs/testing.md"],
	["flume-redis/README.md"],
	["flume-nats/README.md"],
	["flume-tck/README.md"],
	["flume-test-support/README.md"],
];

describe("guide examples", () => {
	for (const guides of programs) {
		test(`of ${guides.join(", ")} compile as one program`, () => {
			assert.deepEqual(
				typeErrorsIn(guides.map((guide) => join(packagesRoot, guide))),
				[],
			);
		});
	}
});
