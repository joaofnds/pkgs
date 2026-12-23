const assert = require("node:assert/strict");
const { before, describe, test } = require("node:test");
const {
	pinnedWorkspacePackages,
} = require("./test/pinned-workspace-packages.cjs");
const { publishRoutes } = require("./test/publish-routes.cjs");
const { QualifiedRelease } = require("./test/qualified-release.cjs");
const { refusalOf, release } = require("./test/release-script.cjs");
const { libraries, versionOf } = require("./test/workspace.cjs");

const NO_GATE = "no qualification gate is defined";

describe("flume-release", () => {
	for (const args of [["qualify"], ["local", "24.22.3 packed-quickstart"]]) {
		test(`${args[0]} refuses while no qualification gate is defined`, () => {
			assert.equal(refusalOf(release(args)), NO_GATE);
		});
	}

	test("refuses an operation other than local, qualify or publish", () => {
		assert.equal(refusalOf(release(["promote"])), "unknown release operation");
	});

	describe("publish", () => {
		let qualified;

		before(() => {
			qualified = new QualifiedRelease();
		});

		for (const library of libraries) {
			test(`refuses ${library} while no qualification gate is defined`, () => {
				const result = qualified.publish({ library });

				assert.equal(refusalOf(result), NO_GATE);
			});
		}

		test("refuses outside a dry run while no qualification gate is defined", () => {
			const result = qualified.publish({ args: [] });

			assert.equal(refusalOf(result), NO_GATE);
		});

		test("reports a library the receipt names no candidate for as published", () => {
			const { status, stdout } = qualified.publish({
				receipt: { ...qualified.receipt, candidates: [] },
			});

			assert.deepEqual(
				{ status, stdout },
				{
					status: 0,
					stdout: `Registry already has @joaofnds/flume ${versionOf("flume")}\n`,
				},
			);
		});

		for (const { label, options, reason } of [
			{
				label: "an unknown project",
				options: { env: { NX_TASK_TARGET_PROJECT: "@joaofnds/bee" } },
				reason: "unknown Flume release project",
			},
			{
				label: "an unsupported argument",
				options: { args: ["--tag=next"] },
				reason: "unsupported release argument --tag=next",
			},
			{
				label: "a missing receipt digest",
				options: { digest: "" },
				reason: "missing FLUME_QUALIFICATION_SHA256",
			},
			{
				label: "a receipt other than the CI-qualified one",
				options: { digest: "another receipt's digest" },
				reason: "qualification differs from the CI result",
			},
			{
				label: "an archive other than the qualified one",
				options: { archive: Buffer.from("rebuilt") },
				reason: "qualified archive changed",
			},
		]) {
			test(`refuses ${label}`, () => {
				assert.equal(refusalOf(qualified.publish(options)), reason);
			});
		}

		for (const { label, change, reason } of [
			{
				label: "a receipt without a revision",
				change: ({ revision: _, ...receipt }) => receipt,
				reason: "missing revision",
			},
			{
				label: "an unknown candidate",
				change: (receipt) => ({ ...receipt, candidates: ["bee"] }),
				reason: "unknown qualification candidate",
			},
			{
				label: "a stale revision",
				change: (receipt) => ({ ...receipt, revision: "stale" }),
				reason: "stale release revision",
			},
			{
				label: "a stale run",
				change: (receipt) => ({ ...receipt, run: "another-run" }),
				reason: "stale qualification run",
			},
			{
				label: "a stale attempt",
				change: (receipt) => ({ ...receipt, attempt: "2" }),
				reason: "stale qualification attempt",
			},
			{
				label: "stale package versions",
				change: (receipt) => ({ ...receipt, versions: {} }),
				reason: "stale package versions",
			},
			{
				label: "a passed gate outside the gate table",
				change: (receipt) => ({ ...receipt, passed: ["another gate"] }),
				reason: "incomplete qualification matrix",
			},
			{
				label: "an incomplete archive list",
				change: ({ archives: [, ...adapters], ...receipt }) => ({
					...receipt,
					archives: adapters,
				}),
				reason: "incomplete qualification archives",
			},
			{
				label: "a stale archive version",
				change: ({ archives: [core, ...adapters], ...receipt }) => ({
					...receipt,
					archives: [{ ...core, version: "0.0.0" }, ...adapters],
				}),
				reason: "stale archive version",
			},
		]) {
			test(`refuses ${label}`, () => {
				const result = qualified.publish({
					receipt: change(qualified.receipt),
				});

				assert.equal(refusalOf(result), reason);
			});
		}

		for (const { label, manifest, reason } of [
			{
				label: "names another package",
				manifest: { name: "@joaofnds/other", version: versionOf("flume") },
				reason: "archive package name differs",
			},
			{
				label: "carries another version",
				manifest: { name: "@joaofnds/flume", version: "99.0.0" },
				reason: "archive package version differs",
			},
		]) {
			test(`refuses a qualified archive that ${label}`, () => {
				const result = qualified.publishQualified(manifest);

				assert.equal(refusalOf(result), reason);
			});
		}
	});
});

describe("packed adapters", () => {
	for (const library of ["flume-redis", "flume-nats"]) {
		test(`${library} shares the host's core at the version packed with it`, () => {
			assert.deepEqual(pinnedWorkspacePackages(library), {
				dependencies: {},
				peerDependencies: { "@joaofnds/flume": versionOf("flume") },
			});
		});
	}
});

describe("nx release publish", () => {
	test("sends only the qualified libraries through the qualification gate", () => {
		const gate = {
			executor: "nx:run-commands",
			command: "bun scripts/flume-release.ts publish",
		};
		const standard = { executor: "@nx/js:release-publish", command: undefined };

		assert.deepEqual(publishRoutes(), {
			"@joaofnds/flume": gate,
			"@joaofnds/flume-redis": gate,
			"@joaofnds/flume-nats": gate,
			"@joaofnds/throughput": standard,
			"@joaofnds/bee": standard,
			"@joaofnds/state-markov": standard,
			"@joaofnds/streams-connector": standard,
		});
	});
});
