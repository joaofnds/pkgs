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
const { after, before, describe, test } = require("node:test");

const root = join(__dirname, "..");
const script = join(__dirname, "flume-release.ts");
const libraries = ["flume", "flume-redis", "flume-nats"];
const undefinedGate = "24.22.3 packed-quickstart";
const run = "isolated-contract-test";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const scoped = (library) => `@joaofnds/${library}`;

function release(args, env = {}) {
	return spawnSync("bun", [script, ...args], {
		cwd: root,
		encoding: "utf8",
		env: { ...process.env, ...env },
	});
}

function refused(result, reason) {
	assert.equal(result.status, 1, result.stdout);
	assert.match(result.stderr, reason);
}

for (const args of [["qualify"], ["local", undefinedGate]]) {
	test(`${args[0]} refuses while no qualification gate is defined`, () => {
		refused(release(args), /no qualification gate is defined/);
	});
}

test("an operation other than local, qualify or publish is refused", () => {
	refused(release(["promote"]), /unknown release operation/);
});

describe("publication", () => {
	const packed = {};
	let revision;
	let versions;
	let scratch;

	before(() => {
		scratch = mkdtempSync(join(tmpdir(), "flume-release-archives-"));
		revision = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: root,
			encoding: "utf8",
		}).trim();
		versions = Object.fromEntries(
			libraries.map((library) => [
				scoped(library),
				require(join(root, "packages", library, "package.json")).version,
			]),
		);
		for (const library of libraries) {
			const file = join(scratch, `${library}.tgz`);
			execFileSync(
				"bun",
				["pm", "pack", "--ignore-scripts", "--filename", file],
				{ cwd: join(root, "packages", library), stdio: "pipe" },
			);
			packed[library] = readFileSync(file);
		}
	});

	after(() => rmSync(scratch, { recursive: true, force: true }));

	function receipt(change = (record) => record) {
		return change({
			revision,
			run,
			attempt: "1",
			versions,
			candidates: [...libraries],
			passed: [],
			archives: libraries.map((library) => ({
				name: scoped(library),
				version: versions[scoped(library)],
				digest: hash(packed[library]),
			})),
		});
	}

	function tarball(manifest) {
		const directory = mkdtempSync(join(tmpdir(), "flume-release-tarball-"));
		try {
			mkdirSync(join(directory, "package"));
			writeFileSync(
				join(directory, "package", "package.json"),
				JSON.stringify(manifest),
			);
			const file = join(directory, "archive.tgz");
			execFileSync("tar", ["-czf", file, "-C", directory, "package"]);
			return readFileSync(file);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}

	function publish({
		library = "flume",
		record = receipt(),
		archive = packed[library],
		pin,
		args = ["--dryRun"],
		env = {},
	} = {}) {
		const directory = mkdtempSync(join(tmpdir(), "flume-release-"));
		try {
			mkdirSync(join(directory, "archives"));
			writeFileSync(join(directory, "archives", `${library}.tgz`), archive);
			const bytes = JSON.stringify(record);
			writeFileSync(join(directory, "qualification.json"), bytes);
			return release(["publish", ...args], {
				GITHUB_RUN_ID: run,
				GITHUB_RUN_ATTEMPT: "1",
				NX_DRY_RUN: "false",
				NX_TASK_TARGET_PROJECT: scoped(library),
				FLUME_RELEASE_DIRECTORY: directory,
				FLUME_QUALIFICATION_SHA256: pin ?? hash(bytes),
				NODE_AUTH_TOKEN: "",
				...env,
			});
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}

	for (const library of libraries) {
		test(`${library} refuses to publish while no qualification gate is defined`, () => {
			refused(publish({ library }), /no qualification gate is defined/);
		});
	}

	test("a publication outside dry run refuses while no qualification gate is defined", () => {
		refused(publish({ args: [] }), /no qualification gate is defined/);
	});

	test("a library the receipt does not name as a candidate is reported as already published", () => {
		const result = publish({
			record: receipt((record) => ({ ...record, candidates: [] })),
		});
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /Registry already has @joaofnds\/flume /);
	});

	for (const [label, options, reason] of [
		[
			"an unknown project",
			{ env: { NX_TASK_TARGET_PROJECT: "@joaofnds/bee" } },
			/unknown Flume release project/,
		],
		[
			"an unsupported argument",
			{ args: ["--tag=next"] },
			/unsupported release argument/,
		],
		[
			"a missing receipt digest",
			{ pin: "" },
			/missing FLUME_QUALIFICATION_SHA256/,
		],
		[
			"a receipt other than the CI-qualified one",
			{ pin: hash("another receipt") },
			/qualification differs from the CI result/,
		],
	]) {
		test(`publication refuses ${label}`, () => {
			refused(publish(options), reason);
		});
	}

	for (const [label, change, reason] of [
		[
			"a receipt without a revision",
			({ revision: _, ...record }) => record,
			/missing revision/,
		],
		[
			"an unknown candidate",
			(record) => ({ ...record, candidates: ["bee"] }),
			/unknown qualification candidate/,
		],
		[
			"a stale revision",
			(record) => ({ ...record, revision: "stale" }),
			/stale release revision/,
		],
		[
			"a stale run",
			(record) => ({ ...record, run: "another-run" }),
			/stale qualification run/,
		],
		[
			"a stale attempt",
			(record) => ({ ...record, attempt: "2" }),
			/stale qualification attempt/,
		],
		[
			"stale package versions",
			(record) => ({ ...record, versions: {} }),
			/stale package versions/,
		],
		[
			"a passed gate outside the gate table",
			(record) => ({ ...record, passed: [undefinedGate] }),
			/incomplete qualification matrix/,
		],
		[
			"an incomplete archive list",
			(record) => ({ ...record, archives: record.archives.slice(1) }),
			/incomplete qualification archives/,
		],
		[
			"a stale archive version",
			(record) => ({
				...record,
				archives: record.archives.map((entry) => ({
					...entry,
					version: "0.0.0",
				})),
			}),
			/stale archive version/,
		],
	]) {
		test(`publication refuses ${label}`, () => {
			refused(publish({ record: receipt(change) }), reason);
		});
	}

	test("publication refuses an archive that differs from the qualified one", () => {
		refused(
			publish({
				archive: Buffer.concat([packed.flume, Buffer.from("rebuild")]),
			}),
			/qualified archive changed/,
		);
	});

	for (const [label, manifest, reason] of [
		[
			"names another package",
			(version) => ({ name: "@joaofnds/other", version }),
			/archive package name differs/,
		],
		[
			"carries another version",
			() => ({ name: "@joaofnds/flume", version: "99.0.0" }),
			/archive package version differs/,
		],
	]) {
		test(`publication refuses a qualified archive that ${label}`, () => {
			const archive = tarball(manifest(versions["@joaofnds/flume"]));
			const record = receipt((record) => ({
				...record,
				archives: record.archives.map((entry) =>
					entry.name === "@joaofnds/flume"
						? { ...entry, digest: hash(archive) }
						: entry,
				),
			}));
			refused(publish({ archive, record }), reason);
		});
	}
});

test("packed adapters pin the core version packed with them, sharing the host's core", () => {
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
			"flume-redis": { dependencies: {}, peerDependencies: core },
			"flume-nats": { dependencies: {}, peerDependencies: core },
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("only the qualified libraries publish through the qualification gate", () => {
	const directory = mkdtempSync(join(tmpdir(), "flume-release-graph-"));
	try {
		const file = join(directory, "graph.json");
		execFileSync("bun", ["run", "nx", "graph", `--file=${file}`], {
			cwd: root,
			env: { ...process.env, NX_DAEMON: "false" },
		});
		const { graph } = JSON.parse(readFileSync(file, "utf8"));
		const routes = Object.fromEntries(
			Object.entries(graph.nodes)
				.filter(([, node]) => "nx-release-publish" in node.data.targets)
				.map(([name, node]) => {
					const target = node.data.targets["nx-release-publish"];
					return [
						name,
						{ executor: target.executor, command: target.options.command },
					];
				}),
		);

		const gate = {
			executor: "nx:run-commands",
			command: "bun scripts/flume-release.ts publish",
		};
		const standard = { executor: "@nx/js:release-publish", command: undefined };
		assert.deepEqual(routes, {
			"@joaofnds/flume": gate,
			"@joaofnds/flume-redis": gate,
			"@joaofnds/flume-nats": gate,
			"@joaofnds/throughput": standard,
			"@joaofnds/bee": standard,
			"@joaofnds/state-markov": standard,
			"@joaofnds/streams-connector": standard,
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
