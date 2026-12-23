const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { join } = require("node:path");
const { root } = require("./workspace.cjs");

const REFUSAL = /^release refused: (?<reason>.+)$/m;

function release(args, env = {}) {
	return spawnSync("bun", [join(root, "scripts/flume-release.ts"), ...args], {
		cwd: root,
		encoding: "utf8",
		env: { ...process.env, ...env },
	});
}

function refusalOf({ status, stdout, stderr }) {
	const refusal = REFUSAL.exec(stderr);

	assert.ok(refusal, `the script refused nothing: ${stdout}${stderr}`);
	assert.equal(status, 1);

	return refusal.groups.reason;
}

module.exports = { release, refusalOf };
