import { RedisConnection } from "./redis-connection";

export interface StreamGroup {
	readonly stream: string;
	readonly group: string;
}

export type StreamCheck = Pick<RedisConnection, "exists">;

export type StreamGroups = Awaited<ReturnType<RedisConnection["xInfoGroups"]>>;

export async function streamDeleted(
	connection: StreamCheck,
	stream: string,
): Promise<boolean> {
	const existing = await connection.exists(stream);
	return existing === 0;
}

export async function requireDeleted(
	connection: StreamCheck,
	stream: string,
	cause: unknown,
): Promise<void> {
	const deleted = await streamDeleted(connection, stream).catch(() => {
		throw cause;
	});

	if (!deleted) throw cause;
}

export async function groupsOf(
	connection: RedisConnection,
	stream: string,
): Promise<StreamGroups> {
	try {
		return await connection.xInfoGroups(stream);
	} catch (cause) {
		await requireDeleted(connection, stream, cause);

		return [];
	}
}

export async function destroyGroup(
	connection: RedisConnection,
	{ stream, group }: StreamGroup,
): Promise<void> {
	try {
		await connection.xGroupDestroy(stream, group);
	} catch (cause) {
		await requireDeleted(connection, stream, cause);
	}
}
