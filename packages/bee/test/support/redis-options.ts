import { RedisOptions } from "bullmq";

export function redisOptions(): RedisOptions {
	const url = new URL(String(process.env.WORKSPACE_TEST_BROKER_URLS));

	return { host: url.hostname, port: Number(url.port) };
}
