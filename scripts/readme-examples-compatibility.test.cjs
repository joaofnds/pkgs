const assert = require("node:assert/strict");
const { join, resolve } = require("node:path");
const { describe, test } = require("node:test");
const { typeErrorsIn } = require("./readme-examples/type-errors-in.cjs");

const packagesRoot = resolve(__dirname, "../packages");

const guides = {
	flume: [
		"README.md",
		"docs/options.md",
		"docs/operating.md",
		"docs/testing.md",
	],
	"flume-redis": ["README.md"],
	"flume-nats": ["README.md"],
	"flume-tck": ["README.md"],
	"flume-test-support": ["README.md"],
};

describe("guide examples", () => {
	for (const [library, files] of Object.entries(guides)) {
		test(`read together, ${library}'s compile as one program`, () => {
			assert.deepEqual(
				typeErrorsIn(files.map((file) => join(packagesRoot, library, file))),
				[],
			);
		});
	}
});
