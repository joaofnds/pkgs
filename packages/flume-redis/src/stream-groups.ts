import { RedisConnection } from "./redis-connection";

export interface StreamGroup {
	readonly stream: string;
	readonly group: string;
}

export type StreamGroups = Awaited<ReturnType<RedisConnection["xInfoGroups"]>>;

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

export async function destroyGroup(
	connection: RedisConnection,
	{ stream, group }: StreamGroup,
): Promise<void> {
	try {
		await connection.xGroupDestroy(stream, group);
	} catch (cause) {
		if (!(await streamDeleted(connection, stream))) throw cause;
	}
}
