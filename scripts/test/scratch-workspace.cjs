const { execFile } = require("node:child_process");
const {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { root } = require("./workspace.cjs");

const RUN_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Runs a script as an Nx target, in a workspace that holds only it and takes its commands from this one. */
async function ranTarget(script) {
	const directory = mkdtempSync(join(tmpdir(), "nx-target-test-"));
	try {
		const project = join(directory, "project");
		mkdirSync(project);
		symlinkSync(join(root, "node_modules"), join(directory, "node_modules"));
		writeFileSync(join(directory, "nx.json"), "{}");
		writeJson(join(directory, "package.json"), {
			...require(join(root, "package.json")),
			workspaces: ["project"],
		});
		writeFileSync(join(project, "script.cjs"), script);
		writeJson(join(project, "package.json"), {
			name: "project",
			scripts: { script: "node script.cjs" },
		});

		return await finished(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function finished(directory) {
	return new Promise((resolve) => {
		execFile(
			"bun",
			["run", "nx", "script", "project", "--output-style=static"],
			{
				cwd: directory,
				env: { ...process.env, NX_DAEMON: "false" },
				timeout: RUN_TIMEOUT_MS,
				maxBuffer: MAX_OUTPUT_BYTES,
			},
			(error, stdout) => resolve({ status: error?.code ?? 0, stdout }),
		);
	});
}

function writeJson(file, value) {
	writeFileSync(file, JSON.stringify(value));
}

module.exports = { ranTarget };
