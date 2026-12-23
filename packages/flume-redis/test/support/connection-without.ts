import { RedisConnection } from "../../src/redis-connection";
import { InspectedServer } from "./inspected-server";
import { OpenedConnections } from "./opened-connections";

export async function connectionWithout(
	server: InspectedServer,
	command: string,
): Promise<AsyncDisposable & { readonly connection: RedisConnection }> {
	const user = await server.userWithout(command);
	const connections = new OpenedConnections();

	return {
		connection: await connections.open(`without-${command}`, user.url),
		[Symbol.asyncDispose]: async () => {
			await connections.close();
			await user[Symbol.asyncDispose]();
		},
	};
}
