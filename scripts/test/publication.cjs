const { scoped } = require("./workspace.cjs");

const TOKEN = "a-registry-token";

function publication({
	directory,
	registry,
	library = "flume",
	args = [],
	env = {},
}) {
	return [
		["publish", `--registry=${registry.url}`, "--tag=latest", ...args],
		{
			...directory.env,
			...registry.env,
			NX_TASK_TARGET_PROJECT: scoped(library),
			NODE_AUTH_TOKEN: TOKEN,
			...env,
		},
	];
}

module.exports = { publication, TOKEN };
