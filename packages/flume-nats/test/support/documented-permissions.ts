import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { quotedSubjects } from "./quoted-subjects";
import { UserPermissions } from "./user-permissions";

const README = join(__dirname, "../../README.md");

export async function documentedPermissions(): Promise<UserPermissions> {
	const readme = await readFile(README, "utf8");
	const [, section] = readme.split("\n## Permissions\n");
	const [permissions] = section.split("\n## ");
	const lists = [...permissions.matchAll(/```\n([^`]+)```/g)].map(([, list]) =>
		quotedSubjects(list),
	);
	const [deployer, reads, emitter, handler, broadcaster, sweeper] = lists;

	return {
		deployer,
		emitter: [...reads, ...emitter],
		handler: [...reads, ...handler],
		broadcaster: [...reads, ...broadcaster],
		sweeper: [...reads, ...sweeper],
	};
}
