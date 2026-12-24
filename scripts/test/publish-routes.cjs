const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { root } = require("./workspace.cjs");

const PUBLISH = "nx-release-publish";

function publishRoutes() {
	const publishable = Object.entries(workspaceGraph().nodes).filter(
		([, { data }]) => PUBLISH in data.targets,
	);

	return Object.fromEntries(
		publishable.map(([name, { data }]) => {
			const { executor, options } = data.targets[PUBLISH];

			return [name, { executor, command: options.command }];
		}),
	);
}

function workspaceGraph() {
	const directory = mkdtempSync(join(tmpdir(), "flume-release-test-"));

	try {
		const file = join(directory, "graph.json");

		execFileSync("bun", ["run", "nx", "graph", `--file=${file}`], {
			cwd: root,
			env: { ...process.env, NX_DAEMON: "false" },
		});

		return JSON.parse(readFileSync(file, "utf8")).graph;
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

module.exports = { publishRoutes };
