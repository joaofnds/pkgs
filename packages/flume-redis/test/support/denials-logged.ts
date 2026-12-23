import { RedisClient } from "./redis-client";

/** How often the server refused `user` the object, which its log names by the key where the user may not touch the key and by the command elsewhere. */
export async function denialsLogged(
	client: RedisClient,
	{ user, object }: { readonly user: string; readonly object: string },
): Promise<number> {
	const entries = await client.aclLog();
	return entries
		.filter((entry) => entry.username === user && entry.object === object)
		.reduce((total, { count }) => total + Number(count), 0);
}
