import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireGates } from "./gates.ts";
import { parseManifest } from "./manifest.ts";
import { QualifiedArchive } from "./qualified-archive.ts";
import { requireThat } from "./require-that.ts";
import { requiredEnv } from "./required-env.ts";
import { runCommand } from "./run-command.ts";

export const REGISTRY = "https://npm.pkg.github.com";

const UNREACHABLE_REGISTRY = "http://127.0.0.1:1";
const PUBLISH_TIMEOUT_MS = 60_000;
const UNPACK_TIMEOUT_MS = 10_000;

export type PublishMode = "release" | "dry-run";

interface Destination {
	readonly registry: string;
	readonly flags: readonly string[];
	readonly credentials: Readonly<Record<string, string>>;
}

export async function publishArchive(
	archive: QualifiedArchive,
	mode: PublishMode,
): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "flume-publish-"));

	try {
		const file = await stage(archive, directory);

		await requirePackedManifest(archive, file);
		requireGates();

		return await upload({ file, directory }, destinationOf(mode));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

async function stage(
	archive: QualifiedArchive,
	directory: string,
): Promise<string> {
	const file = join(directory, "archive.tgz");

	await writeFile(
		join(directory, "package.json"),
		JSON.stringify({ name: "flume-publication-sandbox", private: true }),
	);
	await writeFile(file, archive.bytes, { flag: "wx", mode: 0o400 });

	return file;
}

async function requirePackedManifest(
	archive: QualifiedArchive,
	file: string,
): Promise<void> {
	const manifest = await runCommand(
		"tar",
		["-xOzf", file, "package/package.json"],
		{ timeout: UNPACK_TIMEOUT_MS },
	);
	const packed = parseManifest(manifest);

	requireThat(packed.name === archive.name, "archive package name differs");
	requireThat(
		packed.version === archive.version,
		"archive package version differs",
	);
}

function destinationOf(mode: PublishMode): Destination {
	if (mode === "release")
		return {
			registry: REGISTRY,
			flags: [],
			credentials: { NODE_AUTH_TOKEN: requiredEnv("NODE_AUTH_TOKEN") },
		};

	const placeholder = "local-dry-run-only";

	return {
		registry: UNREACHABLE_REGISTRY,
		flags: ["--dry-run"],
		credentials: {
			NODE_AUTH_TOKEN: placeholder,
			BUN_AUTH_TOKEN: placeholder,
			NPM_TOKEN: placeholder,
		},
	};
}

async function upload(
	{ file, directory }: { readonly file: string; readonly directory: string },
	{ registry, flags, credentials }: Destination,
): Promise<string> {
	const npmrc = join(directory, ".npmrc");

	await writeFile(npmrc, npmrcFor(registry), { mode: 0o600 });

	return runCommand(
		"bun",
		[
			"publish",
			file,
			"--ignore-scripts",
			"--tag",
			"latest",
			"--registry",
			registry,
			...flags,
		],
		{
			cwd: directory,
			env: { ...process.env, NPM_CONFIG_USERCONFIG: npmrc, ...credentials },
			timeout: PUBLISH_TIMEOUT_MS,
		},
	);
}

function npmrcFor(registry: string): string {
	return [
		`registry=${registry}/`,
		`@joaofnds:registry=${registry}/`,
		`//${new URL(registry).host}/:_authToken=\${NODE_AUTH_TOKEN}`,
		"",
	].join("\n");
}
