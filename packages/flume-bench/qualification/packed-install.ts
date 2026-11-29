import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const runtimePackages = ["flume", "flume-redis", "flume-nats"] as const;
export const libraryPackages = [...runtimePackages, "throughput"] as const;
export const sha256 = (data: Buffer) =>
	createHash("sha256").update(data).digest("hex");
const packageRoot = (name: string) => resolve(__dirname, "../..", name);

export interface PackedLibrary {
	readonly name: string;
	readonly version: string;
	readonly file: string;
	readonly digest: string;
}

export async function workspacePackage(name: string) {
	return JSON.parse(
		await readFile(join(packageRoot(name), "package.json"), "utf8"),
	) as {
		name: string;
		version: string;
		peerDependencies?: Record<string, string>;
	};
}

export async function packLibraries(
	output: string,
	published: ReadonlyMap<string, Buffer> = new Map(),
) {
	await mkdir(output);
	const archives: PackedLibrary[] = [];
	for (const name of libraryPackages) {
		const expected = await workspacePackage(name);
		const file = join(output, `${name}.tgz`);
		const previous = published.get(name);
		if (previous) await writeFile(file, previous, { flag: "wx" });
		else
			await exec(
				"bun",
				["pm", "pack", "--ignore-scripts", "--filename", file],
				{ cwd: packageRoot(name) },
			);
		const { stdout } = await exec("tar", [
			"-xOzf",
			file,
			"package/package.json",
		]);
		const manifest = JSON.parse(stdout);
		assert.equal(manifest.name, expected.name);
		assert.equal(manifest.version, expected.version);
		archives.push({
			name: expected.name,
			version: expected.version,
			file,
			digest: sha256(await readFile(file)),
		});
	}
	return archives;
}

export async function installPackages(directory: string) {
	const output = join(directory, "archives");
	const consumer = join(directory, "consumer");
	await mkdir(consumer);
	let archives: PackedLibrary[];
	const source = process.env.FLUME_RELEASE_ARCHIVES;
	if (source) {
		const digests = JSON.parse(process.env.FLUME_RELEASE_DIGESTS ?? "null");
		assert.ok(digests, "missing qualified archive digests");
		await mkdir(output);
		archives = [];
		for (const name of libraryPackages) {
			const manifest = await workspacePackage(name);
			const bytes = await readFile(join(source, `${name}.tgz`));
			const digest = sha256(bytes);
			assert.equal(
				digest,
				digests[manifest.name],
				`qualified archive changed: ${name}`,
			);
			const file = join(output, `${name}.tgz`);
			await writeFile(file, bytes, { flag: "wx" });
			archives.push({
				name: manifest.name,
				version: manifest.version,
				digest,
				file,
			});
		}
	} else {
		archives = await packLibraries(output);
	}
	const dependencies: Record<string, string> = {};
	const overrides = Object.fromEntries(
		archives.map((artifact) => [artifact.name, `file:${artifact.file}`]),
	);
	for (const name of libraryPackages)
		Object.assign(
			dependencies,
			(await workspacePackage(name)).peerDependencies,
		);
	await writeFile(
		join(consumer, "package.json"),
		JSON.stringify({
			name: "flume-qualified-consumer",
			private: true,
			dependencies: { ...dependencies, ...overrides },
			overrides,
		}),
	);
	const cache = join(
		process.env.FLUME_RELEASE_DIRECTORY ?? directory,
		"install-cache",
	);
	await exec(
		"bun",
		["install", "--ignore-scripts", "--no-progress", "--cache-dir", cache],
		{
			cwd: consumer,
			timeout: 60000,
		},
	);
	for (const artifact of archives) {
		const installed = await realpath(
			join(consumer, "node_modules", artifact.name),
		);
		assert.ok(
			installed.startsWith(`${await realpath(consumer)}/`),
			"package resolved outside the fresh install",
		);
		const metadata = JSON.parse(
			await readFile(join(installed, "package.json"), "utf8"),
		);
		assert.equal(metadata.name, artifact.name);
		assert.equal(metadata.version, artifact.version);
	}
	return { consumer, archives };
}
