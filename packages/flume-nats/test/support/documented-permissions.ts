import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { quotedSubjects } from "./quoted-subjects";
import { PermissionsByUser } from "./user-permissions";

const README = join(import.meta.dirname, "../../README.md");

export async function documentedPermissions(): Promise<PermissionsByUser> {
	const readme = await readFile(README, "utf8");
	const [, section] = readme.split("\n## Permissions\n");
	const [permissions] = section.split("\n## ");
	const lists = Array.from(permissions.matchAll(/```\n([^`]+)```/g)).map(
		([, list]) => quotedSubjects(list),
	);
	const subscribe = Array.from(
		permissions.matchAll(/subscribe\s+to `([^`]+)`/g),
	).map(([, subject]) => subject);
	const [deployer, reads, emitter, handler, broadcaster, sweeper] = lists;

	return {
		deployer: { publish: deployer, subscribe },
		emitter: { publish: [...reads, ...emitter], subscribe },
		handler: { publish: [...reads, ...handler], subscribe },
		broadcaster: { publish: [...reads, ...broadcaster], subscribe },
		sweeper: { publish: [...reads, ...sweeper], subscribe },
	};
}
