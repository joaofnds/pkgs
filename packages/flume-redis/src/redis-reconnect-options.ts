import { InvalidFlumeConfigurationError, observeSafely } from "@joaofnds/flume";
import { RedisClientOptions, SocketTimeoutError } from "redis";

const minimumWait = 25;
const maximumWait = 10_000;
const jitterMs = 199;

function invalidStrategy(): InvalidFlumeConfigurationError {
	return new InvalidFlumeConfigurationError(
		"redis.socket.reconnectStrategy",
		"false or a synchronous callback returning stop or an integer nominal delay from 25 through 10000 ms",
	);
}

export function redisReconnectOptions(
	redis: RedisClientOptions,
): RedisClientOptions {
	const strategy = redis.socket?.reconnectStrategy;
	if (strategy === undefined || strategy === false) return redis;

	if (typeof strategy !== "function") throw invalidStrategy();

	return {
		...redis,
		socket: {
			...redis.socket,
			reconnectStrategy(retries, cause) {
				if (cause instanceof SocketTimeoutError) return false;

				try {
					const result: unknown = strategy(retries, cause);
					if (result === false || result instanceof Error) return result;

					if (
						typeof result !== "number" ||
						!Number.isSafeInteger(result) ||
						result < minimumWait ||
						result > maximumWait
					) {
						observeSafely(() => result);
						return invalidStrategy();
					}

					const lower = Math.min(result, maximumWait - jitterMs);
					return lower + Math.floor(Math.random() * (jitterMs + 1));
				} catch {
					// A thrown strategy makes node-redis retry with its own default. Returning an error ends the dial.
					return invalidStrategy();
				}
			},
		},
	};
}
