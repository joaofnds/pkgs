const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { archiveHolding, packed } = require("./archives.cjs");
const { inScratchDirectory } = require("./in-scratch-directory.cjs");
const { release } = require("./release-script.cjs");
const { libraries, root, scoped, versionOf } = require("./workspace.cjs");

const RUN = "isolated-contract-test";
const ATTEMPT = "1";

class QualifiedRelease {
	constructor() {
		this.archives = Object.fromEntries(
			libraries.map((library) => [library, packed(library)]),
		);
		this.receipt = {
			revision: execFileSync("git", ["rev-parse", "HEAD"], {
				cwd: root,
				encoding: "utf8",
			}).trim(),
			run: RUN,
			attempt: ATTEMPT,
			versions: Object.fromEntries(
				libraries.map((library) => [scoped(library), versionOf(library)]),
			),
			candidates: libraries,
			passed: [],
			archives: libraries.map((library) => ({
				name: scoped(library),
				version: versionOf(library),
				digest: sha256(this.archives[library]),
			})),
		};
	}

	publish({
		library = "flume",
		receipt = this.receipt,
		archive = this.archives[library],
		digest = sha256(JSON.stringify(receipt)),
		args = ["--dryRun"],
		env = {},
	} = {}) {
		return inScratchDirectory((directory) => {
			mkdirSync(join(directory, "archives"));
			writeFileSync(join(directory, "archives", `${library}.tgz`), archive);
			writeFileSync(
				join(directory, "qualification.json"),
				JSON.stringify(receipt),
			);

			return release(["publish", ...args], {
				GITHUB_RUN_ID: RUN,
				GITHUB_RUN_ATTEMPT: ATTEMPT,
				NX_DRY_RUN: "false",
				NX_TASK_TARGET_PROJECT: scoped(library),
				FLUME_RELEASE_DIRECTORY: directory,
				FLUME_QUALIFICATION_SHA256: digest,
				NODE_AUTH_TOKEN: "",
				...env,
			});
		});
	}

	publishQualified(manifest) {
		const archive = archiveHolding(manifest);
		const [core, ...adapters] = this.receipt.archives;

		return this.publish({
			archive,
			receipt: {
				...this.receipt,
				archives: [{ ...core, digest: sha256(archive) }, ...adapters],
			},
		});
	}
}

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

module.exports = { QualifiedRelease };
