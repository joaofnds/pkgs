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
	await using opening = new AsyncDisposableStack();
	const user = opening.use(await server.userWithout(command));
	const connections = opening.use(new OpenedConnections());
	const connection = await connections.open(`without-${command}`, {
		url: user.url,
	});
	const opened = opening.move();

	return {
		connection,
		grant: user.grant,
		[Symbol.asyncDispose]: () => opened.disposeAsync(),
	};
}
