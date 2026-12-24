const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { join } = require("node:path");
const { text } = require("node:stream/consumers");
const { root } = require("./workspace.cjs");

const REFUSAL = /^release refused: (?<reason>.+)$/m;

async function release(args, env = {}) {
	const script = spawn(
		"bun",
		[join(root, "scripts/flume-release.ts"), ...args],
		{ cwd: root, env: { ...process.env, ...env } },
	);
	const [stdout, stderr, [status]] = await Promise.all([
		text(script.stdout),
		text(script.stderr),
		once(script, "exit"),
	]);

	return { status, stdout, stderr };
}

async function released(args, env) {
	const { status, stdout, stderr } = await release(args, env);

	assert.equal(status, 0, `the script failed: ${stdout}${stderr}`);
}

async function refusalOf(args, env) {
	const { status, stdout, stderr } = await release(args, env);
	const refusal = REFUSAL.exec(stderr);

	assert.ok(refusal, `the script refused nothing: ${stdout}${stderr}`);
	assert.equal(status, 1);

	return refusal.groups.reason;
}

module.exports = { released, refusalOf };
