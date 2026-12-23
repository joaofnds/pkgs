import { RedisConnection } from "./redis-connection";

export type StreamGroups = Awaited<ReturnType<RedisConnection["xInfoGroups"]>>;

/** Tells a read of a deleted stream from one that failed, since the server's reply to it carries no code of its own. */
export async function streamDeleted(
	connection: RedisConnection,
	stream: string,
): Promise<boolean> {
	return (await connection.exists(stream)) === 0;
}

/** The groups of `stream`, none once a retire has deleted it. */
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
