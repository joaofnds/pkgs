import { InvalidFlumeConfigurationError } from "@joaofnds/flume";
import { RedisClient } from "redis";

export interface RedisBrokerOptions {
	readonly url: string;
}

export function validateRedisBrokerOptions(options: RedisBrokerOptions): void {
	const { url, ...unsupported } = options;
	const [option] = Object.keys(unsupported);
	if (option !== undefined)
		throw new InvalidFlumeConfigurationError({
			field: option,
			requirement: "a supported option",
		});
	if (!isRedisUrl(url))
		throw new InvalidFlumeConfigurationError({
			field: "url",
			requirement: "a redis:, rediss: or unix: URL",
		});
}

function isRedisUrl(url: unknown): boolean {
	if (typeof url !== "string") return false;

	try {
		RedisClient.parseURL(url);
		return true;
	} catch {
		return false;
	}
}
