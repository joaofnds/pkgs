const { manifestIn, packed } = require("./archives.cjs");

function pinnedWorkspacePackages(library) {
	const manifest = manifestIn(packed(library));

	return {
		dependencies: fromWorkspace(manifest.dependencies),
		peerDependencies: fromWorkspace(manifest.peerDependencies),
	};
}

function fromWorkspace(dependencies = {}) {
	return Object.fromEntries(
		Object.entries(dependencies).filter(([name]) =>
			name.startsWith("@joaofnds/"),
		),
	);
}

module.exports = { pinnedWorkspacePackages };
