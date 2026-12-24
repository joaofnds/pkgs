const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { join } = require("node:path");
const { text } = require("node:stream/consumers");
const { folderOf, root } = require("./workspace.cjs");

/** Runs a shell command beside a Redis of its own, and answers the status the run ended with. */
async function besideRedis(command) {
	const run = spawn(
		"bun",
		[
			join(root, "scripts/with-services.ts"),
			"--isolated",
			"redis",
			"sh",
			"-c",
			command,
		],
		{ cwd: folderOf("flume-redis") },
	);
	const [stdout, , [status]] = await Promise.all([
		text(run.stdout),
		text(run.stderr),
		once(run, "exit"),
	]);

	return { status, stdout };
}

module.exports = { besideRedis };
