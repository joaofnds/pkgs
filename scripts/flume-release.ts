import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const registry = "https://npm.pkg.github.com";
const sandbox = "http://127.0.0.1:1";
const root = resolve(__dirname, "..");
const libraries = ["flume", "flume-redis", "flume-nats", "throughput"] as const;
const gates: readonly string[] = [];
const noGate = "no qualification gate is defined";

type Library = (typeof libraries)[number];

interface Manifest {
	readonly name: string;
	readonly version: string;
}

interface Archive extends Manifest {
	readonly digest: string;
}

interface Qualification {
	readonly revision: string;
	readonly run: string;
	readonly attempt: string;
	readonly versions: Readonly<Record<string, string>>;
	readonly candidates: readonly Library[];
	readonly archives: readonly Archive[];
	readonly passed: readonly string[];
}

function isLibrary(name: string): name is Library {
	return libraries.some((library) => library === name);
}

function sha256(data: Buffer) {
	return createHash("sha256").update(data).digest("hex");
}

function required(name: string) {
	const value = process.env[name];
	assert.ok(value, `missing ${name}`);
	return value;
}

function field(value: unknown, key: string): unknown {
	assert.ok(
		typeof value === "object" && value !== null,
		`${key} has no record`,
	);
	assert.ok(Object.hasOwn(value, key), `missing ${key}`);
	return Reflect.get(value, key);
}

function text(value: unknown, key: string) {
	const found = field(value, key);
	assert.ok(typeof found === "string", `${key} is not text`);
	return found;
}

function list(value: unknown, key: string): readonly unknown[] {
	const found = field(value, key);
	assert.ok(Array.isArray(found), `${key} is not a list`);
	return found;
}

function manifest(value: unknown): Manifest {
	return { name: text(value, "name"), version: text(value, "version") };
}

function qualification(bytes: Buffer): Qualification {
	const value: unknown = JSON.parse(bytes.toString());
	const versions = field(value, "versions");
	assert.ok(
		typeof versions === "object" && versions !== null,
		"versions is not a record",
	);
	return {
		revision: text(value, "revision"),
		run: text(value, "run"),
		attempt: text(value, "attempt"),
		versions: Object.fromEntries(
			Object.keys(versions).map((name) => [name, text(versions, name)]),
		),
		candidates: list(value, "candidates").map((name) => {
			assert.ok(
				typeof name === "string" && isLibrary(name),
				"unknown qualification candidate",
			);
			return name;
		}),
		archives: list(value, "archives").map((archive) => ({
			...manifest(archive),
			digest: text(archive, "digest"),
		})),
		passed: list(value, "passed").map((gate) => {
			assert.ok(typeof gate === "string", "passed gate is not text");
			return gate;
		}),
	};
}

async function revision() {
	return (
		await exec("git", ["rev-parse", "HEAD"], { cwd: root })
	).stdout.trim();
}

async function versions() {
	const entries = await Promise.all(
		libraries.map(async (library) => {
			const file = join(root, "packages", library, "package.json");
			const { name, version } = manifest(
				JSON.parse(await readFile(file, "utf8")),
			);
			return [name, version];
		}),
	);
	return Object.fromEntries(entries);
}

async function publish(directory: string, name: Library, dryRun: boolean) {
	const expectedDigest = required("FLUME_QUALIFICATION_SHA256");
	const bytes = await readFile(join(directory, "qualification.json"));
	assert.equal(
		sha256(bytes),
		expectedDigest,
		"qualification differs from the CI result",
	);
	const receipt = qualification(bytes);
	assert.equal(receipt.revision, await revision(), "stale release revision");
	assert.equal(
		receipt.run,
		required("GITHUB_RUN_ID"),
		"stale qualification run",
	);
	assert.equal(
		receipt.attempt,
		required("GITHUB_RUN_ATTEMPT"),
		"stale qualification attempt",
	);
	assert.deepEqual(
		receipt.versions,
		await versions(),
		"stale package versions",
	);
	if (!receipt.candidates.includes(name)) {
		console.log(
			"Registry already has",
			name,
			receipt.versions[`@joaofnds/${name}`],
		);
		return;
	}
	assert.deepEqual(receipt.passed, gates, "incomplete qualification matrix");
	assert.deepEqual(
		receipt.archives.map((a) => a.name),
		libraries.map((library) => `@joaofnds/${library}`),
		"incomplete qualification archives",
	);
	const qualified = receipt.archives.find(
		(a) => a.name === `@joaofnds/${name}`,
	);
	assert.ok(qualified);
	assert.equal(
		qualified.version,
		receipt.versions[qualified.name],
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
		const packed = manifest(
			JSON.parse(
				(await exec("tar", ["-xOzf", file, "package/package.json"])).stdout,
			),
		);
		assert.equal(packed.name, qualified.name, "archive package name differs");
		assert.equal(
			packed.version,
			qualified.version,
			"archive package version differs",
		);
		assert.ok(gates.length > 0, noGate);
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
	if (mode === "local" || mode === "qualify") assert.fail(noGate);
	assert.equal(mode, "publish", "unknown release operation");
	const directory = required("FLUME_RELEASE_DIRECTORY");
	const name = required("NX_TASK_TARGET_PROJECT").replace(/^@joaofnds\//, "");
	assert.ok(isLibrary(name), "unknown Flume release project");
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
