const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { describe, test } = require("node:test");

const nxRequire = createRequire(require.resolve("nx/package.json"));
const { findMatchingProjects } = nxRequire(
	"./dist/src/utils/find-matching-projects.js",
);

describe("Nx project selection", () => {
	const projects = {
		"@joaofnds/flume": {
			name: "@joaofnds/flume",
			data: { root: "packages/flume" },
		},
		"@joaofnds/flume-redis": {
			name: "@joaofnds/flume-redis",
			data: { root: "packages/flume-redis" },
		},
	};

	test("includes the directory itself in a recursive directory selector", () => {
		const selected = findMatchingProjects(
			["directory:packages/flume/**"],
			projects,
		);

		assert.deepEqual(selected, ["@joaofnds/flume"]);
	});

	test("selects packages by name and excludes a recursive directory", () => {
		const selected = findMatchingProjects(
			["name:@joaofnds/flume*", "!directory:packages/flume/**"],
			projects,
		);

		assert.deepEqual(selected, ["@joaofnds/flume-redis"]);
	});

	test("includes directory roots in brace alternatives", () => {
		const selected = findMatchingProjects(
			["directory:{packages/flume/**,packages/flume-redis/**}"],
			projects,
		);

		assert.deepEqual(selected, ["@joaofnds/flume", "@joaofnds/flume-redis"]);
	});
});
