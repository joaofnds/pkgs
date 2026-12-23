import { RedisConnection } from "../../src/redis-connection";
import { InspectedServer } from "./inspected-server";
import { OpenedConnections } from "./opened-connections";

export interface DeniedConnection extends AsyncDisposable {
	readonly connection: RedisConnection;
	grant(rules: string[]): Promise<void>;
}

export async function connectionWithout(
	server: InspectedServer,
	command: string,
): Promise<DeniedConnection> {
	const user = await server.userWithout(command);
	const connections = new OpenedConnections();

	return {
		connection: await connections.open(`without-${command}`, user.url),
		grant: user.grant,
		[Symbol.asyncDispose]: async () => {
			await connections.close();
			await user[Symbol.asyncDispose]();
		},
	};
}
