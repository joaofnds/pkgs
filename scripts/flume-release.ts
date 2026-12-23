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
import { ReleaseRefusedError } from "./release/release-refused-error.ts";
import { requireThat } from "./release/require-that.ts";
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
	requireThat(isLibrary(name), "unknown Flume release project");

	return name;
}

function publishMode(args: readonly string[]): PublishMode {
	const unsupported = args.filter((arg) => !PERMITTED_ARGUMENTS.has(arg));
	requireThat(
		unsupported.length === 0,
		`unsupported release argument ${unsupported.join(" ")}`,
	);

	const dryRun =
		process.env.NX_DRY_RUN === "true" ||
		args.some((arg) => arg.startsWith("--dry"));

	return dryRun ? "dry-run" : "release";
}

async function main([operation, ...args]: readonly string[]): Promise<void> {
	if (operation === "local" || operation === "qualify") requireGates();

	requireThat(operation === "publish", "unknown release operation");

	console.log(await publish(releasedLibrary(), publishMode(args)));
}

void main(process.argv.slice(2)).catch((error: unknown) => {
	console.error(error instanceof ReleaseRefusedError ? error.message : error);
	process.exitCode = 1;
});
