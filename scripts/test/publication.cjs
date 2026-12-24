const { scoped } = require("./workspace.cjs");

const TOKEN = "a-registry-token";

function publication({ directory, registry, library = "flume", args = [] }) {
	return [
		["publish", `--registry=${registry.url}`, "--tag=latest", ...args],
		{
			...directory.env,
			NX_TASK_TARGET_PROJECT: scoped(library),
			NPM_CONFIG_USERCONFIG: registry.settings,
			NODE_AUTH_TOKEN: TOKEN,
		},
	];
}

module.exports = { publication, TOKEN };
