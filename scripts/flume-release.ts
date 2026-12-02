import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify, stripVTControlCharacters } from "node:util";
import {
	libraryPackages,
	packLibraries,
	sha256,
	workspacePackage,
} from "../packages/flume-bench/qualification/packed-install";
import {
	type Archive,
	matrix,
	nodeTuples,
	type Observation,
	selectedGates,
	validateObservations,
} from "./flume-release-evidence";

const exec = promisify(execFile);
const registry = "https://npm.pkg.github.com";
const sandbox = "http://127.0.0.1:1";

const root = resolve(__dirname, "..");
// Nx running on Bun drops and reorders lines of a piped stdout, which cuts evidence rows.
const nx = require.resolve("nx/bin/nx.js");
type Name = (typeof libraryPackages)[number];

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
interface Distribution {
	tarball: string;
	integrity?: string;
	shasum?: string;
}
async function registryFetch(url: string) {
	assert.equal(new URL(url).origin, registry, "unexpected release registry");
	return fetch(url, {
		headers: { authorization: `Bearer ${required("NODE_AUTH_TOKEN")}` },
		signal: AbortSignal.timeout(30000),
	});
}
async function distribution(name: string, version: string) {
	const packageName = `@joaofnds/${name}`;
	const response = await registryFetch(`${registry}/@joaofnds%2f${name}`);
	if (response.status === 404) return undefined;
	assert.ok(
		response.ok,
		`registry lookup failed for ${packageName}: ${response.status}`,
	);
	const metadata = (await response.json()) as {
		name: string;
		versions: Record<string, { dist: Distribution }>;
	};
	assert.equal(metadata.name, packageName);
	const released = metadata.versions[version];
	if (!released) return undefined;
	assert.ok(
		released.dist?.tarball && (released.dist.integrity || released.dist.shasum),
		"missing distribution metadata",
	);
	return released.dist;
}
async function fetchArchive(dist: Distribution) {
	const response = await registryFetch(dist.tarball);
	assert.ok(response.ok, "qualified dependency download failed");
	const bytes = Buffer.from(await response.arrayBuffer());
	if (dist.integrity) {
		const m = /^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/]+=*)$/.exec(
			dist.integrity,
		);
		assert.ok(m, "unsupported registry archive integrity");
		assert.equal(
			createHash(m[1]).update(bytes).digest("base64"),
			m[2],
			"registry archive integrity mismatch",
		);
	} else {
		assert.equal(
			createHash("sha1").update(bytes).digest("hex"),
			dist.shasum,
			"registry archive checksum mismatch",
		);
	}
	return bytes;
}

async function runTarget(
	gate: string,
	archives: Archive[],
	toolchainNode: string,
	env: NodeJS.ProcessEnv,
) {
	const [, scenario, backend, kind] = gate.split(" ");
	const workload = Boolean(backend);
	const target = workload ? "workloads" : scenario;
	const child = spawn(
		toolchainNode,
		[
			nx,
			"run",
			`@joaofnds/flume-bench:qualify:${target}`,
			"--skip-nx-cache",
			// Nx's stream style ends a line at every pipe chunk and cuts long evidence rows.
			"--output-style=static",
		],
		{
			cwd: root,
			env: {
				...env,
				FLUME_WORKLOAD_CASE: scenario,
				FLUME_WORKLOAD_BACKEND: backend,
				FLUME_WORKLOAD_KIND: kind,
			},
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	const finished = once(child, "close");
	const rows: Observation[] = [];
	const unparsed: number[] = [];
	for await (const line of createInterface({ input: child.stdout })) {
		console.log(line);
		const plain = stripVTControlCharacters(line);
		const start = plain.indexOf("{");
		if (start < 0) continue;
		try {
			rows.push(JSON.parse(plain.slice(start)));
		} catch {
			unparsed.push(plain.length);
		}
	}
	const [code, signal] = await finished;
	assert.equal(code, 0, `${gate} failed ${signal ?? ""}`);
	try {
		validateObservations(gate, archives, rows);
	} catch (failure) {
		console.error(
			`${gate} output lines holding { that are not JSON, by length: [${unparsed.join(", ")}]`,
		);
		throw failure;
	}
}

async function qualificationNodes() {
	const nodes = required("FLUME_QUALIFICATION_NODES").split(delimiter);
	const actual = await Promise.all(
		nodes.map(async (node) =>
			(await exec(node, ["-p", "process.versions.node"])).stdout.trim(),
		),
	);
	assert.deepEqual(actual, nodeTuples, "incomplete supported Node matrix");
	return nodes;
}

async function exerciseArchives(
	directory: string,
	nodes: string[],
	published: ReadonlyMap<string, Buffer>,
	gates: readonly string[],
	onFailure?: (gate: string, cause: unknown) => void,
) {
	const passed: string[] = [];
	const toolchainNode = (
		await exec("node", ["-p", "process.execPath"])
	).stdout.trim();
	const build = await exec(
		toolchainNode,
		[
			nx,
			"run-many",
			"--target=build",
			`--projects=${libraryPackages.map((pkg) => `@joaofnds/${pkg}`).join(",")}`,
			"--skip-nx-cache",
			"--output-style=static",
		],
		{ cwd: root },
	);
	console.log(build.stdout);
	const archivesDirectory = join(directory, "archives");
	const archives = await packLibraries(archivesDirectory, published);
	const manifestArchives = archives.map(({ name, version, digest }) => ({
		name,
		version,
		digest,
	}));
	for (const [index, node] of nodes.entries()) {
		const env = {
			...process.env,
			FLUME_RELEASE_DIRECTORY: directory,
			PATH: dirname(node) + delimiter + process.env.PATH,
			FLUME_RELEASE_ARCHIVES: archivesDirectory,
			FLUME_RELEASE_DIGESTS: JSON.stringify(
				Object.fromEntries(archives.map((a) => [a.name, a.digest])),
			),
			FLUME_QUALIFICATION_NODES: node,
			FLUME_FAULT_NODE: node,
			FLUME_WORKLOAD_RUNTIME: "node",
			FLUME_WORKLOAD_PROFILE: "replicated",
			NX_DAEMON: "false",
			NX_TASKS_RUNNER_DYNAMIC_OUTPUT: "false",
		};
		const version = nodeTuples[index];
		for (const gate of gates.filter((cell) => cell.startsWith(`${version} `))) {
			try {
				await runTarget(gate, manifestArchives, toolchainNode, env);
				passed.push(gate);
			} catch (cause) {
				if (!onFailure) throw cause;
				onFailure(gate, cause);
			}
		}
	}
	return { archives: manifestArchives, passed };
}

async function qualifyLocally(requested: readonly string[]) {
	const gates = selectedGates(requested);
	const nodes = await qualificationNodes();
	const scratch = await mkdtemp(join(tmpdir(), "flume-local-matrix-"));
	try {
		const failed: string[] = [];
		const result = await exerciseArchives(
			scratch,
			nodes,
			new Map(),
			gates,
			(gate, cause) => {
				failed.push(gate);
				console.error(
					JSON.stringify({
						type: "local-gate-failure",
						gate,
						reason: cause instanceof Error ? cause.message : String(cause),
					}),
				);
			},
		);
		console.log(
			JSON.stringify({ type: "local-qualification", ...result, failed }),
		);
		if (failed.length) process.exitCode = 1;
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

async function qualify(directory: string) {
	const manifest: Qualification = {
		revision: await revision(),
		run: required("GITHUB_RUN_ID"),
		attempt: required("GITHUB_RUN_ATTEMPT"),
		versions: await versions(),
		candidates: [],
		archives: [],
		passed: [],
	};
	const releases = new Map<string, Distribution>();
	for (const name of libraryPackages) {
		const dist = await distribution(
			name,
			manifest.versions[`@joaofnds/${name}`],
		);
		if (dist) releases.set(name, dist);
		else manifest.candidates.push(name);
	}
	if (manifest.candidates.length) {
		const nodes = await qualificationNodes();
		const published = new Map<string, Buffer>();
		for (const [name, dist] of releases)
			published.set(name, await fetchArchive(dist));
		const result = await exerciseArchives(
			directory,
			nodes,
			published,
			matrix(),
		);
		manifest.archives = result.archives;
		manifest.passed = result.passed;
	}
	assert.equal(
		await revision(),
		manifest.revision,
		"release revision changed during qualification",
	);
	const bytes = Buffer.from(JSON.stringify(manifest));
	await writeFile(join(directory, "qualification.json"), bytes, { flag: "wx" });
	await appendFile(required("GITHUB_OUTPUT"), `digest=${sha256(bytes)}\n`);
	console.log(JSON.stringify(manifest));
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
	assert.deepEqual(
		manifest.passed,
		matrix(),
		"incomplete qualification matrix",
	);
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
	if (mode === "local") return qualifyLocally(args);
	const directory = required("FLUME_RELEASE_DIRECTORY");
	if (mode === "qualify") return qualify(directory);
	assert.equal(mode, "publish", "unknown release operation");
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
