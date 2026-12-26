const { spawnSync } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

/** What `bun check` reports for a project that exists only for this check. */
exports.typeErrorsOf = function typeErrorsOf({
	tsconfig,
	sources = {},
	args = [],
}) {
	const directory = mkdtempSync(join(tmpdir(), "type-errors-"));

	try {
		const files = { ...sources, "tsconfig.json": JSON.stringify(tsconfig) };
		for (const [name, content] of Object.entries(files)) {
			writeFileSync(join(directory, name), content);
		}

		const check = spawnSync("bun", ["check", "--all", ...args], {
			cwd: directory,
			encoding: "utf8",
		});
		if (check.status === null) {
			throw check.error ?? new Error(`bun check ended on ${check.signal}`);
		}

		return check.status === 0 ? "" : check.stdout + check.stderr;
	} finally {
		rmSync(directory, { recursive: true });
	}
};
