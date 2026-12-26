import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { quotedSubjects } from "./quoted-subjects";
import { PermissionsByUser } from "./user-permissions";

const CONFIGURATION = join(import.meta.dirname, "../nats.conf");

export async function grantedPermissions(): Promise<PermissionsByUser> {
	const configuration = await readFile(CONFIGURATION, "utf8");
	const permissionsOf = (user: string) => {
		const [, permissions] = configuration.split(`{ user: ${user},`);
		const [, subscribe] = permissions.split("subscribe: [");
		const [, publish] = permissions.split("publish: [");

		return {
			publish: quotedSubjects(publish.split("]")[0]),
			subscribe: quotedSubjects(subscribe.split("]")[0]),
		};
	};

	return {
		deployer: permissionsOf("deployer"),
		emitter: permissionsOf("emitter"),
		handler: permissionsOf("handler"),
		broadcaster: permissionsOf("broadcaster"),
		sweeper: permissionsOf("sweeper"),
	};
}
