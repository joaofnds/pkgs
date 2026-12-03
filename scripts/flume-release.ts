import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
	libraryPackages,
	sha256,
	workspacePackage,
} from "../packages/flume-bench/qualification/packed-install";

const exec = promisify(execFile);
const registry = "https://npm.pkg.github.com";
const sandbox = "http://127.0.0.1:1";

const root = resolve(__dirname, "..");
const gates: readonly string[] = [];
type Name = (typeof libraryPackages)[number];

interface Archive {
	name: string;
	version: string;
	digest: string;
}

interface Qualification {
	revision: string;
	run: string;
	attempt: string;
	versions: Record<string, string>;
	candidates: Name[];
	archives: Archive[];
	passed: string[];
}

function required(name: string) {
	const value = process.env[name];
	assert.ok(value, `missing ${name}`);
	return value;
}
async function revision() {
	return (
		await exec("git", ["rev-parse", "HEAD"], { cwd: root })
	).stdout.trim();
}
async function versions() {
	const entries = await Promise.all(
		libraryPackages.map(async (name) => {
			const manifest = await workspacePackage(name);
			return [manifest.name, manifest.version];
		}),
	);
	return Object.fromEntries(entries) as Record<string, string>;
}
async function publish(directory: string, name: Name, dryRun: boolean) {
	const expectedDigest = required("FLUME_QUALIFICATION_SHA256");
	const bytes = await readFile(join(directory, "qualification.json"));
	assert.equal(
		sha256(bytes),
		expectedDigest,
		"qualification differs from the CI result",
	);
	const manifest: Qualification = JSON.parse(bytes.toString());
	assert.equal(manifest.revision, await revision(), "stale release revision");
	assert.equal(
		manifest.run,
		required("GITHUB_RUN_ID"),
		"stale qualification run",
	);
	assert.equal(
		manifest.attempt,
		required("GITHUB_RUN_ATTEMPT"),
		"stale qualification attempt",
	);
	assert.deepEqual(
		manifest.versions,
		await versions(),
		"stale package versions",
	);
	if (!manifest.candidates.includes(name)) {
		console.log(
			"Registry already has",
			name,
			manifest.versions[`@joaofnds/${name}`],
		);
		return;
	}
	assert.deepEqual(manifest.passed, gates, "incomplete qualification matrix");
	assert.deepEqual(
		manifest.archives.map((a) => a.name),
		libraryPackages.map((pkg) => `@joaofnds/${pkg}`),
		"incomplete qualification archives",
	);
	const qualified = manifest.archives.find(
		(a) => a.name === `@joaofnds/${name}`,
	);
	assert.ok(qualified);
	assert.equal(
		qualified.version,
		manifest.versions[qualified.name],
		"stale archive version",
	);
	const archive = await readFile(join(directory, "archives", `${name}.tgz`));
	assert.equal(sha256(archive), qualified.digest, "qualified archive changed");
	const staging = await mkdtemp(join(tmpdir(), "flume-publish-"));
	try {
		await writeFile(
			join(staging, "package.json"),
			JSON.stringify({ name: "flume-publication-sandbox", private: true }),
		);
		const file = join(staging, `${name}.tgz`);
		await writeFile(file, archive, { flag: "wx", mode: 0o400 });
		const packed = JSON.parse(
			(await exec("tar", ["-xOzf", file, "package/package.json"])).stdout,
		);
		assert.equal(packed.name, qualified.name, "archive package name differs");
		assert.equal(
			packed.version,
			qualified.version,
			"archive package version differs",
		);
		assert.ok(gates.length > 0, "no qualification gate is defined");
		const destination = dryRun ? sandbox : registry;
		const auth = dryRun ? "local-dry-run-only" : required("NODE_AUTH_TOKEN");
		const npmrc = join(staging, ".npmrc");
		await writeFile(
			npmrc,
			`registry=${destination}/\n@joaofnds:registry=${destination}/\n//${new URL(destination).host}/:_authToken=\${NODE_AUTH_TOKEN}\n`,
			{ mode: 0o600 },
		);
		const args = [
			"publish",
			file,
			"--ignore-scripts",
			"--tag",
			"latest",
			"--registry",
			destination,
		];
		if (dryRun) args.push("--dry-run");
		const { stdout } = await exec("bun", args, {
			cwd: staging,
			env: {
				...process.env,
				NPM_CONFIG_USERCONFIG: npmrc,
				NODE_AUTH_TOKEN: auth,
				...(dryRun && {
					BUN_AUTH_TOKEN: auth,
					NPM_TOKEN: auth,
				}),
			},
			timeout: 60000,
		});
		console.log(stdout);
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

async function main() {
	const [mode, ...args] = process.argv.slice(2);
	if (mode === "local" || mode === "qualify")
		assert.ok(gates.length > 0, "no qualification gate is defined");
	assert.equal(mode, "publish", "unknown release operation");
	const directory = required("FLUME_RELEASE_DIRECTORY");
	const name = required("NX_TASK_TARGET_PROJECT").replace(
		/^@joaofnds\//,
		"",
	) as Name;
	assert.ok(libraryPackages.includes(name), "unknown Flume release project");
	const permitted = new Set([
		`--registry=${registry}`,
		"--tag=latest",
		"--dryRun",
		"--dryRun=true",
		"--dry-run",
	]);
	assert.ok(
		args.every((arg) => permitted.has(arg)),
		`unsupported release argument: ${args.join(" ")}`,
	);
	return publish(
		directory,
		name,
		process.env.NX_DRY_RUN === "true" ||
			args.some((arg) => arg.startsWith("--dry")),
	);
}
void main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
