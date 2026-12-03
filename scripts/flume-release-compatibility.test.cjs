const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

test("Flume qualification refuses every gate while no qualification gate is defined", () => {
	for (const args of [["qualify"], ["local", "24.22.3 packed-quickstart"]]) {
		const result = spawnSync(
			"bun",
			[join(__dirname, "flume-release.ts"), ...args],
			{ cwd: join(__dirname, ".."), encoding: "utf8" },
		);
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stderr, /no qualification gate is defined/);
	}
});

test("Flume publication refuses a receipt other than the CI-qualified one, and every receipt while no qualification gate is defined", () => {
	const root = join(__dirname, "..");
	const directory = mkdtempSync(join(tmpdir(), "flume-release-dry-run-"));
	const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
	try {
		const archives = join(directory, "archives");
		mkdirSync(archives);
		const file = join(archives, "flume.tgz");
		execFileSync(
			"bun",
			["pm", "pack", "--ignore-scripts", "--filename", file],
			{ cwd: join(root, "packages/flume"), stdio: "pipe" },
		);
		const exact = readFileSync(file);
		const versions = Object.fromEntries(
			["flume", "flume-redis", "flume-nats", "throughput"].map((name) => {
				const pkg = require(join(root, "packages", name, "package.json"));
				return [pkg.name, pkg.version];
			}),
		);
		const record = {
			revision: execFileSync("git", ["rev-parse", "HEAD"], {
				cwd: root,
				encoding: "utf8",
			}).trim(),
			run: "isolated-contract-test",
			attempt: "1",
			versions,
			candidates: ["flume"],
			passed: [],
			archives: Object.entries(versions).map(([name, version]) => ({
				name,
				version,
				digest: hash(exact),
			})),
		};
		const dryRun = (receipt, pin) => {
			const bytes = JSON.stringify(receipt);
			writeFileSync(join(directory, "qualification.json"), bytes);
			return spawnSync(
				"bun",
				[join(__dirname, "flume-release.ts"), "publish", "--dryRun"],
				{
					cwd: root,
					encoding: "utf8",
					env: {
						...process.env,
						GITHUB_RUN_ID: record.run,
						GITHUB_RUN_ATTEMPT: "1",
						NX_DRY_RUN: "true",
						NX_TASK_TARGET_PROJECT: "@joaofnds/flume",
						FLUME_RELEASE_DIRECTORY: directory,
						FLUME_QUALIFICATION_SHA256: pin ?? hash(bytes),
					},
				},
			);
		};
		const rejected = (receipt, reason, pin) => {
			const result = dryRun(receipt, pin);
			assert.equal(result.status, 1, result.stdout);
			assert.match(result.stderr, reason);
		};
		rejected(record, /missing FLUME_QUALIFICATION_SHA256/, "");
		rejected(
			{ ...record, candidates: [] },
			/differs from the CI result/,
			hash(JSON.stringify(record)),
		);
		rejected({ ...record, revision: "stale" }, /stale release revision/);
		rejected({ ...record, attempt: "2" }, /stale qualification attempt/);
		rejected({ ...record, versions: {} }, /stale package versions/);
		rejected(
			{ ...record, passed: ["24.22.3 packed-quickstart"] },
			/incomplete qualification matrix/,
		);
		writeFileSync(file, Buffer.concat([exact, Buffer.from("rebuild")]));
		rejected(record, /qualified archive changed/);
		const contents = join(directory, "package");
		mkdirSync(contents);
		for (const [name, version, reason] of [
			[
				"@joaofnds/other",
				versions["@joaofnds/flume"],
				/archive package name differs/,
			],
			["@joaofnds/flume", "99.0.0", /archive package version differs/],
		]) {
			writeFileSync(
				join(contents, "package.json"),
				JSON.stringify({ name, version }),
			);
			execFileSync("tar", ["-czf", file, "-C", directory, "package"]);
			const alternate = {
				...record,
				archives: record.archives.map((entry) => ({
					...entry,
					digest: hash(readFileSync(file)),
				})),
			};
			rejected(alternate, reason);
		}
		writeFileSync(file, exact);
		rejected(record, /no qualification gate is defined/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("packed adapters pin the core and throughput versions packed with them, sharing the host's core", () => {
	const root = join(__dirname, "..");
	const directory = mkdtempSync(join(tmpdir(), "flume-pins-"));
	const version = (name) =>
		require(join(root, "packages", name, "package.json")).version;
	const internal = (dependencies = {}) =>
		Object.fromEntries(
			Object.entries(dependencies).filter(([name]) =>
				name.startsWith("@joaofnds/"),
			),
		);
	try {
		const pins = Object.fromEntries(
			["flume-redis", "flume-nats"].map((name) => {
				const file = join(directory, `${name}.tgz`);
				execFileSync(
					"bun",
					["pm", "pack", "--ignore-scripts", "--filename", file],
					{ cwd: join(root, "packages", name), stdio: "pipe" },
				);
				const manifest = JSON.parse(
					execFileSync("tar", ["-xOzf", file, "package/package.json"], {
						encoding: "utf8",
					}),
				);
				return [
					name,
					{
						dependencies: internal(manifest.dependencies),
						peerDependencies: internal(manifest.peerDependencies),
					},
				];
			}),
		);

		const core = { "@joaofnds/flume": version("flume") };
		assert.deepEqual(pins, {
			"flume-redis": {
				dependencies: { "@joaofnds/throughput": version("throughput") },
				peerDependencies: core,
			},
			"flume-nats": { dependencies: {}, peerDependencies: core },
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("every qualified library publishes through the qualification gate", () => {
	const root = join(__dirname, "..");
	const commands = Object.fromEntries(
		["flume", "flume-redis", "flume-nats", "throughput"].map((name) => {
			const project = JSON.parse(
				execFileSync(
					"bun",
					["run", "nx", "show", "project", `@joaofnds/${name}`, "--json"],
					{
						cwd: root,
						encoding: "utf8",
						env: { ...process.env, NX_DAEMON: "false" },
					},
				),
			);
			return [name, project.targets["nx-release-publish"].options.command];
		}),
	);

	assert.deepEqual(commands, {
		flume: "bun scripts/flume-release.ts publish",
		"flume-redis": "bun scripts/flume-release.ts publish",
		"flume-nats": "bun scripts/flume-release.ts publish",
		throughput: "bun scripts/flume-release.ts publish",
	});
});
