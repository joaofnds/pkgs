const {
	cpSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { released } = require("./release-script.cjs");
const { versionOf } = require("./workspace.cjs");

class ReleaseDirectory {
	#path = mkdtempSync(join(tmpdir(), "flume-release-test-"));

	static async packed() {
		const directory = new ReleaseDirectory();

		try {
			await released(["pack"], directory.env);
		} catch (error) {
			directory.remove();
			throw error;
		}

		return directory;
	}

	/** The archives a release is about to publish, or the ones packed now when no release runs. */
	static async shipped() {
		const released = process.env.FLUME_RELEASE_DIRECTORY;

		return released
			? ReleaseDirectory.#copyOf(released)
			: ReleaseDirectory.packed();
	}

	static #copyOf(path) {
		const copy = new ReleaseDirectory();

		cpSync(path, copy.#path, { recursive: true });

		return copy;
	}

	get env() {
		return { FLUME_RELEASE_DIRECTORY: this.#path };
	}

	get files() {
		return readdirSync(this.#path).sort();
	}

	copy() {
		return ReleaseDirectory.#copyOf(this.#path);
	}

	pathOf(file) {
		return join(this.#path, file);
	}

	read(file) {
		return readFileSync(this.pathOf(file));
	}

	replace(file, bytes) {
		rmSync(this.pathOf(file));
		writeFileSync(this.pathOf(file), bytes);
	}

	remove() {
		rmSync(this.#path, { recursive: true, force: true });
	}

	[Symbol.dispose]() {
		this.remove();
	}
}

function archiveOf(library) {
	return `joaofnds-${library}-${versionOf(library)}.tgz`;
}

module.exports = { ReleaseDirectory, archiveOf };
