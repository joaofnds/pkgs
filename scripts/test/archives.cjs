const { execFileSync } = require("node:child_process");
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { inScratchDirectory } = require("./in-scratch-directory.cjs");
const { folderOf } = require("./workspace.cjs");

function packed(library) {
	return inScratchDirectory((directory) => {
		const file = join(directory, "archive.tgz");

		execFileSync(
			"bun",
			["pm", "pack", "--ignore-scripts", "--filename", file],
			{ cwd: folderOf(library), stdio: "pipe" },
		);

		return readFileSync(file);
	});
}

function archiveHolding(manifest) {
	return inScratchDirectory((directory) => {
		const file = join(directory, "archive.tgz");

		mkdirSync(join(directory, "package"));
		writeFileSync(
			join(directory, "package", "package.json"),
			JSON.stringify(manifest),
		);
		execFileSync("tar", ["-czf", file, "-C", directory, "package"]);

		return readFileSync(file);
	});
}

function manifestIn(archive) {
	const manifest = execFileSync("tar", ["-xOzf", "-", "package/package.json"], {
		input: archive,
		encoding: "utf8",
	});

	return JSON.parse(manifest);
}

module.exports = { packed, archiveHolding, manifestIn };
