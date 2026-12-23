import { RedisClient } from "./redis-client";

export async function serverConfig(
	client: RedisClient,
	settings: Record<string, string>,
): Promise<AsyncDisposable> {
	const previous = await client.configGet(Object.keys(settings));

	await client.configSet(settings);

	return {
		[Symbol.asyncDispose]: async () => {
			await client.configSet(previous);
		},
	};
}
