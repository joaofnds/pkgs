const assert = require("node:assert/strict");
const { after, before, beforeEach, describe, test } = require("node:test");
const { checksumOf } = require("./test/checksum-of.cjs");
const { FakeRegistry } = require("./test/fake-registry.cjs");
const { publication, TOKEN } = require("./test/publication.cjs");
const { publishRoutes } = require("./test/publish-routes.cjs");
const { archiveOf, ReleaseDirectory } = require("./test/release-directory.cjs");
const { refusalOf, released } = require("./test/release-script.cjs");
const { libraries, versionOf } = require("./test/workspace.cjs");

describe("flume-release", () => {
	let directory;

	before(async () => {
		directory = await ReleaseDirectory.packed();
	});

	after(() => directory[Symbol.dispose]());

	describe("pack", () => {
		test("writes one archive per library at its version, and their checksums", () => {
			const archives = libraries.map(archiveOf);
			const checksums = archives.map(
				(archive) => `${checksumOf(directory.read(archive))}  ${archive}\n`,
			);

			assert.deepEqual(directory.files, ["SHA256SUMS", ...archives].sort());
			assert.equal(String(directory.read("SHA256SUMS")), checksums.join(""));
		});
	});

	describe("publish", () => {
		let registry;

		before(async () => {
			registry = await FakeRegistry.start();
		});

		after(() => registry.stop());

		beforeEach(() => registry.reset());

		for (const library of libraries) {
			test(`sends the registry the packed ${library} archive`, async () => {
				await released(...publication({ directory, registry, library }));

				assert.deepEqual(registry.published, [
					{
						name: `@joaofnds/${library}`,
						versions: [versionOf(library)],
						tags: { latest: versionOf(library) },
						checksum: checksumOf(directory.read(archiveOf(library))),
						authorization: `Bearer ${TOKEN}`,
					},
				]);
			});
		}

		test("sends nothing on a dry run", async () => {
			await released(
				...publication({ directory, registry, args: ["--dryRun=true"] }),
			);

			assert.deepEqual(registry.published, []);
		});

		test("sends nothing when Nx reaches it from another package's dry run", async () => {
			await released(
				...publication({ directory, registry, env: { NX_DRY_RUN: "true" } }),
			);

			assert.deepEqual(registry.published, []);
		});

		test("sends nothing when the registry already holds the version", async () => {
			registry.holds("@joaofnds/flume", versionOf("flume"));

			await released(...publication({ directory, registry }));

			assert.deepEqual(registry.published, []);
		});

		test("refuses an archive that changed after it was packed", async () => {
			using changed = directory.copy();
			changed.replace(archiveOf("flume"), "rebuilt");

			const reason = await refusalOf(
				...publication({ directory: changed, registry }),
			);

			assert.equal(
				reason,
				`${archiveOf("flume")} is not the archive that was packed`,
			);
		});

		test("refuses a project that is no flume library", async () => {
			const reason = await refusalOf(
				...publication({ directory, registry, library: "bee" }),
			);

			assert.equal(reason, "@joaofnds/bee is no flume library");
		});

		test("refuses to run without a registry and a tag", async () => {
			const [, env] = publication({ directory, registry });

			const reason = await refusalOf(["publish"], env);

			assert.equal(reason, "publish needs a --registry and a --tag");
		});
	});

	test("refuses an operation other than pack or publish", async () => {
		const reason = await refusalOf(["promote"], directory.env);

		assert.equal(reason, "promote is neither pack nor publish");
	});

	test("refuses to run without a release directory", async () => {
		const reason = await refusalOf(["pack"], { FLUME_RELEASE_DIRECTORY: "" });

		assert.equal(reason, "missing FLUME_RELEASE_DIRECTORY");
	});
});

describe("nx release publish", () => {
	test("sends the flume libraries through the release script", () => {
		const packed = {
			executor: "nx:run-commands",
			command: "bun scripts/flume-release.ts publish",
		};
		const standard = { executor: "@nx/js:release-publish", command: undefined };

		assert.deepEqual(publishRoutes(), {
			"@joaofnds/flume": packed,
			"@joaofnds/flume-redis": packed,
			"@joaofnds/flume-nats": packed,
			"@joaofnds/throughput": standard,
			"@joaofnds/bee": standard,
			"@joaofnds/state-markov": standard,
			"@joaofnds/streams-connector": standard,
		});
	});
});
