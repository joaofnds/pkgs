const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { inScratchDirectory } = require("./in-scratch-directory.cjs");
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
	return inScratchDirectory((directory) => {
		const file = join(directory, "graph.json");

		execFileSync("bun", ["run", "nx", "graph", `--file=${file}`], {
			cwd: root,
			env: { ...process.env, NX_DAEMON: "false" },
		});

		return JSON.parse(readFileSync(file, "utf8")).graph;
	});
}

module.exports = { publishRoutes };
