import { RedisClient } from "./redis-client";

export async function denialsLogged(
	client: RedisClient,
	{
		user,
		keyOrCommand,
	}: { readonly user: string; readonly keyOrCommand: string },
): Promise<number> {
	const entries = await client.aclLog();
	return entries
		.filter((entry) => entry.username === user && entry.object === keyOrCommand)
		.reduce((total, { count }) => total + Number(count), 0);
}
