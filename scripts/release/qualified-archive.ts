import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gates } from "./gates.ts";
import { Library, libraries } from "./libraries.ts";
import { Manifest, parseManifest } from "./manifest.ts";
import { parseQualification, Qualification } from "./qualification.ts";
import { requireThat } from "./require-that.ts";
import { requiredEnv } from "./required-env.ts";
import { runCommand } from "./run-command.ts";

const REVISION_TIMEOUT_MS = 10_000;

const root = resolve(import.meta.dirname, "../..");

export interface QualifiedArchive extends Manifest {
	readonly bytes: Buffer;
}

export async function readQualification(
	directory: string,
): Promise<Qualification> {
	const bytes = await readFile(join(directory, "qualification.json"));
	requireThat(
		sha256(bytes) === requiredEnv("FLUME_QUALIFICATION_SHA256"),
		"qualification differs from the CI result",
	);

	const qualification = parseQualification(bytes.toString());

	requireThat(
		qualification.revision === (await revision()),
		"stale release revision",
	);
	requireThat(
		qualification.run === requiredEnv("GITHUB_RUN_ID"),
		"stale qualification run",
	);
	requireThat(
		qualification.attempt === requiredEnv("GITHUB_RUN_ATTEMPT"),
		"stale qualification attempt",
	);
	requireThat(
		isDeepStrictEqual(qualification.versions, await versions()),
		"stale package versions",
	);

	return qualification;
}

export async function readQualifiedArchive(
	directory: string,
	library: Library,
	{ passed, archives, versions }: Qualification,
): Promise<QualifiedArchive> {
	requireThat(
		isDeepStrictEqual(passed, gates),
		"incomplete qualification matrix",
	);

	const archive = archives[library];
	requireThat(
		archive.version === versions[archive.name],
		"stale archive version",
	);

	const bytes = await readFile(join(directory, "archives", `${library}.tgz`));
	requireThat(sha256(bytes) === archive.digest, "qualified archive changed");

	return { name: archive.name, version: archive.version, bytes };
}

function sha256(data: Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

async function revision(): Promise<string> {
	const head = await runCommand("git", ["rev-parse", "HEAD"], {
		cwd: root,
		timeout: REVISION_TIMEOUT_MS,
	});

	return head.trim();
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
