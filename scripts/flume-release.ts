import assert from "node:assert/strict";
import { requireGates } from "./release/gates.ts";
import { isLibrary, Library, packageName } from "./release/libraries.ts";
import {
	PublishMode,
	publishArchive,
	REGISTRY,
} from "./release/publish-archive.ts";
import {
	readQualification,
	readQualifiedArchive,
} from "./release/qualified-archive.ts";
import { requiredEnv } from "./release/required-env.ts";

const PERMITTED_ARGUMENTS: ReadonlySet<string> = new Set([
	`--registry=${REGISTRY}`,
	"--tag=latest",
	"--dryRun",
	"--dryRun=true",
	"--dry-run",
]);

async function publish(library: Library, mode: PublishMode): Promise<string> {
	const directory = requiredEnv("FLUME_RELEASE_DIRECTORY");
	const qualification = await readQualification(directory);
	const name = packageName(library);
	if (!qualification.candidates.includes(library))
		return `Registry already has ${name} ${qualification.versions[name]}`;

	const archive = await readQualifiedArchive(directory, library, qualification);

	return publishArchive(archive, mode);
}

function releasedLibrary(): Library {
	const name = requiredEnv("NX_TASK_TARGET_PROJECT").replace(
		/^@joaofnds\//,
		"",
	);
	assert.ok(isLibrary(name), "unknown Flume release project");

	return name;
}

function publishMode(args: readonly string[]): PublishMode {
	assert.ok(
		args.every((arg) => PERMITTED_ARGUMENTS.has(arg)),
		`unsupported release argument: ${args.join(" ")}`,
	);

	const dryRun =
		process.env.NX_DRY_RUN === "true" ||
		args.some((arg) => arg.startsWith("--dry"));

	return dryRun ? "dry-run" : "release";
}

async function main([operation, ...args]: readonly string[]): Promise<void> {
	if (operation === "local" || operation === "qualify") requireGates();

	assert.equal(operation, "publish", "unknown release operation");

	console.log(await publish(releasedLibrary(), publishMode(args)));
}

void main(process.argv.slice(2)).catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
