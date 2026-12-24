import { runCommand } from "./run-command.ts";

const PUBLISH_TIMEOUT_MS = 60_000;

export interface Publication {
	readonly registry: string;
	readonly tag: string;
	readonly dryRun: boolean;
}

/** A release that stopped halfway runs again, so a version the registry already holds is no failure. */
export function publishArchive(
	archive: string,
	{ registry, tag, dryRun }: Publication,
): Promise<string> {
	return runCommand(
		"bun",
		[
			"publish",
			archive,
			"--ignore-scripts",
			"--tolerate-republish",
			"--registry",
			registry,
			"--tag",
			tag,
			...(dryRun ? ["--dry-run"] : []),
		],
		{ timeout: PUBLISH_TIMEOUT_MS },
	);
}
