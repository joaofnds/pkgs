const assert = require("node:assert/strict");
const { test } = require("node:test");
const { ranTarget } = require("./test/scratch-workspace.cjs");

test("nx prints a failed target's output to its last line", async () => {
	const { status, stdout } = await ranTarget(`
		process.stdout.write("a line of output\\n".repeat(200_000));
		process.stdout.write("the last line\\n");
		process.exitCode = 1;
	`);

	assert.equal(status, 1);
	assert.ok(stdout.split("\n").includes("the last line"));
});
