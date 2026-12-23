import { RedisConnection } from "./redis-connection";

export type StreamGroups = Awaited<ReturnType<RedisConnection["xInfoGroups"]>>;

/** The server's reply to a read of a deleted stream carries no code of its own. */
export async function streamDeleted(
	connection: RedisConnection,
	stream: string,
): Promise<boolean> {
	return (await connection.exists(stream)) === 0;
}

export async function groupsOf(
	connection: RedisConnection,
	stream: string,
): Promise<StreamGroups> {
	try {
		return await connection.xInfoGroups(stream);
	} catch (cause) {
		if (await streamDeleted(connection, stream)) return [];

		throw cause;
	}
}
