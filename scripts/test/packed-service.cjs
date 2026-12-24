const { execFile } = require("node:child_process");
const { copyFileSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { promisify } = require("node:util");
const { archiveOf } = require("./release-directory.cjs");
const { folderOf, libraries, root, scoped } = require("./workspace.cjs");

const exec = promisify(execFile);
const PROGRAM = "order-service.mjs";
const INSTALL_TIMEOUT_MS = 60_000;
const RUN_TIMEOUT_MS = 90_000;

class PackedService {
	#path = mkdtempSync(join(tmpdir(), "flume-packed-service-"));

	static async installed(directory) {
		const service = new PackedService();

		try {
			await service.#install(directory);
		} catch (error) {
			service.remove();
			throw error;
		}

		return service;
	}

	runOn(adapter) {
		return exec(
			"bun",
			[
				join(root, "scripts/with-services.ts"),
				"--isolated",
				adapter,
				process.execPath,
				join(this.#path, PROGRAM),
				adapter,
			],
			{ cwd: folderOf(`flume-${adapter}`), timeout: RUN_TIMEOUT_MS },
		);
	}

	manifestOf(library) {
		return require(
			join(this.#path, "node_modules", scoped(library), "package.json"),
		);
	}

	remove() {
		rmSync(this.#path, { recursive: true, force: true });
	}

	async #install(directory) {
		const archives = libraries.map((library) => [
			scoped(library),
			`file:${directory.pathOf(archiveOf(library))}`,
		]);

		writeFileSync(
			join(this.#path, "package.json"),
			JSON.stringify({
				private: true,
				dependencies: { ...Object.fromEntries(archives), ...drivers() },
			}),
		);
		copyFileSync(
			join(root, "scripts/packed-service", PROGRAM),
			join(this.#path, PROGRAM),
		);

		await exec(
			"bun",
			[
				"install",
				"--linker=isolated",
				`--cache-dir=${join(this.#path, ".cache")}`,
			],
			{ cwd: this.#path, timeout: INSTALL_TIMEOUT_MS },
		);
	}
}

/** The versions the adapters are tested with, so a new driver release cannot fail this run. */
function drivers() {
	const adapters = ["flume-redis", "flume-nats"].map((library) =>
		require(join(folderOf(library), "package.json")),
	);

	return Object.fromEntries(
		adapters.flatMap(({ peerDependencies, devDependencies }) =>
			Object.keys(peerDependencies)
				.filter((name) => !name.startsWith("@joaofnds/"))
				.map((name) => [name, devDependencies[name]]),
		),
	);
}

module.exports = { PackedService };
