import { RedisClient } from "./redis-client";

/** The log names the key where the user may not touch it, and the command elsewhere. */
export async function denialsLogged(
	client: RedisClient,
	{ user, object }: { readonly user: string; readonly object: string },
): Promise<number> {
	const entries = await client.aclLog();
	return entries
		.filter((entry) => entry.username === user && entry.object === object)
		.reduce((total, { count }) => total + Number(count), 0);
}
