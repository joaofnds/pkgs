import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { quotedSubjects } from "./quoted-subjects";
import { UserPermissions } from "./user-permissions";

const CONFIGURATION = join(__dirname, "../nats.conf");

export async function grantedPermissions(): Promise<UserPermissions> {
	const configuration = await readFile(CONFIGURATION, "utf8");
	const publishedBy = (user: string) => {
		const [, after] = configuration.split(`{ user: ${user},`);
		const [, publish] = after.split("publish: [");
		const [subjects] = publish.split("]");

		return quotedSubjects(subjects);
	};

	return {
		deployer: publishedBy("deployer"),
		emitter: publishedBy("emitter"),
		handler: publishedBy("handler"),
		broadcaster: publishedBy("broadcaster"),
		sweeper: publishedBy("sweeper"),
	};
}
