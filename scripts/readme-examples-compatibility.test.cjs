const assert = require("node:assert/strict");
const { join, resolve } = require("node:path");
const { describe, test } = require("node:test");
const { examplesIn } = require("./readme-examples/examples-in.cjs");
const { typeErrorsOf } = require("./test/type-errors-of.cjs");

const packagesRoot = resolve(__dirname, "../packages");

const programs = [
	{
		guides: [
			"flume/README.md",
			"flume/docs/options.md",
			"flume/docs/operating.md",
		],
	},
	{ guides: ["flume/docs/testing.md"] },
	{ guides: ["flume-redis/README.md"] },
	{ guides: ["flume-nats/README.md"] },
	{ guides: ["flume-tck/README.md"] },
	{ guides: ["flume-test-support/README.md"] },
	{ guides: ["state-markov/README.md"] },
	{ guides: ["throughput/README.md"] },
	{ guides: ["bee/README.md"], config: "nest.tsconfig.json" },
	{ guides: ["streams-connector/README.md"], config: "nest.tsconfig.json" },
];

describe("guide examples", () => {
	for (const { guides, config = "tsconfig.json" } of programs) {
		test(`of ${guides.join(", ")} compile as one program`, () => {
			const program = guides
				.flatMap((guide) => examplesIn(join(packagesRoot, guide)))
				.join("\n");

			const errors = typeErrorsOf({
				tsconfig: {
					extends: join(__dirname, "readme-examples", config),
					files: ["program.ts"],
				},
				sources: { "program.ts": program },
				args: ["--no-follow-imports", "program.ts"],
			});

			assert.equal(errors, "");
		});
	}
});
