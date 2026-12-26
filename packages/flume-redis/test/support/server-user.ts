import { SystemRandom } from "@joaofnds/flume";

import { brokerUrl } from "../broker-url";
import { asUser } from "./as-user";

export interface ServerUser extends AsyncDisposable {
	readonly name: string;
	readonly url: string;
	grant(rules: readonly string[]): Promise<void>;
}

interface AccessControl {
	aclSetUser(name: string, rules: string[]): Promise<unknown>;
	aclDelUser(name: string): Promise<unknown>;
}

export async function serverUser(
	server: AccessControl,
	rules: readonly string[],
): Promise<ServerUser> {
	const name = `flume-${new SystemRandom().id()}`;

	await server.aclSetUser(name, ["on", `>${name}`, ...rules]);

	return {
		name,
		url: asUser({ name, server: brokerUrl() }),
		grant: async (granted) => {
			await server.aclSetUser(name, Array.from(granted));
		},
		[Symbol.asyncDispose]: async () => {
			await server.aclDelUser(name);
		},
	};
}
