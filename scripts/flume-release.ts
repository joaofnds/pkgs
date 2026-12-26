import { parseArgs } from "node:util";

import { libraryOf } from "./release/libraries.ts";
import { Publication, publishArchive } from "./release/publish-archive.ts";
import { ReleaseArchives } from "./release/release-archives.ts";
import { ReleaseRefusedError } from "./release/release-refused-error.ts";
import { requiredEnv } from "./release/required-env.ts";

async function publish(
	archives: ReleaseArchives,
	args: readonly string[],
): Promise<void> {
	const library = libraryOf(requiredEnv("NX_TASK_TARGET_PROJECT"));
	const archive = await archives.packed(library);

	console.log(await publishArchive(archive, publicationIn(args)));
}

function publicationIn(args: readonly string[]): Publication {
	const { registry, tag, dryRun } = parseArgs({
		args: Array.from(args),
		options: {
			registry: { type: "string" },
			tag: { type: "string" },
			dryRun: { type: "string" },
		},
	}).values;
	if (registry === undefined || tag === undefined) {
		throw new ReleaseRefusedError("publish needs a --registry and a --tag");
	}

	return {
		registry,
		tag,
		dryRun: dryRun === "true" || process.env.NX_DRY_RUN === "true",
	};
}

async function main([operation, ...args]: readonly string[]): Promise<void> {
	const archives = new ReleaseArchives(requiredEnv("FLUME_RELEASE_DIRECTORY"));
	switch (operation) {
		case "pack":
			return archives.pack();
		case "publish":
			return publish(archives, args);
		default:
			throw new ReleaseRefusedError(`${operation} is neither pack nor publish`);
	}
}

void main(process.argv.slice(2)).catch((error: unknown) => {
	console.error(error instanceof ReleaseRefusedError ? error.message : error);
	process.exitCode = 1;
});
