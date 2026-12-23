import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gates } from "./gates.ts";
import { Library, libraries, packageName } from "./libraries.ts";
import { Manifest, parseManifest } from "./manifest.ts";
import { parseQualification, Qualification } from "./qualification.ts";
import { requiredEnv } from "./required-env.ts";
import { runCommand } from "./run-command.ts";

const root = resolve(import.meta.dirname, "../..");

export interface QualifiedArchive extends Manifest {
	readonly bytes: Buffer;
}

/** The qualification CI recorded for this run of the release at this revision. */
export async function readQualification(
	directory: string,
): Promise<Qualification> {
	const bytes = await readFile(join(directory, "qualification.json"));
	assert.equal(
		sha256(bytes),
		requiredEnv("FLUME_QUALIFICATION_SHA256"),
		"qualification differs from the CI result",
	);

	const qualification = parseQualification(bytes.toString());

	assert.equal(
		qualification.revision,
		await revision(),
		"stale release revision",
	);
	assert.equal(
		qualification.run,
		requiredEnv("GITHUB_RUN_ID"),
		"stale qualification run",
	);
	assert.equal(
		qualification.attempt,
		requiredEnv("GITHUB_RUN_ATTEMPT"),
		"stale qualification attempt",
	);
	assert.deepEqual(
		qualification.versions,
		await versions(),
		"stale package versions",
	);

	return qualification;
}

/** The library's archive, once the qualification shows it is the one every gate passed. */
export async function readQualifiedArchive(
	directory: string,
	library: Library,
	{ passed, archives, versions }: Qualification,
): Promise<QualifiedArchive> {
	assert.deepEqual(passed, gates, "incomplete qualification matrix");
	assert.deepEqual(
		archives.map(({ name }) => name),
		libraries.map(packageName),
		"incomplete qualification archives",
	);

	const archive = archives.find(({ name }) => name === packageName(library));
	assert.ok(archive);
	assert.equal(
		archive.version,
		versions[archive.name],
		"stale archive version",
	);

	const bytes = await readFile(join(directory, "archives", `${library}.tgz`));
	assert.equal(sha256(bytes), archive.digest, "qualified archive changed");

	return { name: archive.name, version: archive.version, bytes };
}

function sha256(data: Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

async function revision(): Promise<string> {
	const { stdout } = await runCommand("git", ["rev-parse", "HEAD"], {
		cwd: root,
	});

	return stdout.trim();
}

async function versions(): Promise<Readonly<Record<string, string>>> {
	const manifests = await Promise.all(
		libraries.map(async (library) => {
			const file = join(root, "packages", library, "package.json");

			return parseManifest(await readFile(file, "utf8"));
		}),
	);

	return Object.fromEntries(
		manifests.map(({ name, version }) => [name, version]),
	);
}
