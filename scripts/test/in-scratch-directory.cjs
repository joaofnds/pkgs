const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

function inScratchDirectory(use) {
	const directory = mkdtempSync(join(tmpdir(), "flume-release-test-"));

	try {
		return use(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

module.exports = { inScratchDirectory };
