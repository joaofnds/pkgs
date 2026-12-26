const assert = require("node:assert/strict");
const { join, resolve } = require("node:path");
const { describe, test } = require("node:test");
const { examplesIn } = require("./readme-examples/examples-in.cjs");
const { typeErrorsOf } = require("./test/type-errors-of.cjs");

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
			const program = guides
				.flatMap((guide) => examplesIn(join(packagesRoot, guide)))
				.join("\n");

			const errors = typeErrorsOf({
				tsconfig: {
					extends: join(__dirname, "readme-examples/tsconfig.json"),
					files: ["program.ts"],
				},
				sources: { "program.ts": program },
				args: ["--no-follow-imports", "program.ts"],
			});

			assert.equal(errors, "");
		});
	}
});
