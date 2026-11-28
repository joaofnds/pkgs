import { InvalidFlumeConfigurationError, observeSafely } from "@joaofnds/flume";
import { NodeConnectionOptions } from "@nats-io/transport-node";

function validInteger(
	value: number,
	field: string,
	min: number,
	max: number,
): number {
	if (!Number.isSafeInteger(value) || value < min || value > max)
		throw new InvalidFlumeConfigurationError(
			`nats.${field}`,
			`an integer from ${min} through ${max}`,
		);

	return value;
}

export function nativeReconnect(
	options: NodeConnectionOptions,
): NodeConnectionOptions {
	if (options.reconnectToServer !== undefined)
		throw new InvalidFlumeConfigurationError(
			"nats.reconnectToServer",
			"the native server pool and its bounded reconnect policy",
		);

	const handler = options.reconnectDelayHandler;
	const customTiming = [
		options.reconnectTimeWait,
		options.reconnectJitter,
		options.reconnectJitterTLS,
	].some((v) => v !== undefined);
	if (
		options.reconnect === false &&
		(handler !== undefined ||
			customTiming ||
			options.maxReconnectAttempts !== undefined)
	)
		throw new InvalidFlumeConfigurationError(
			"nats.reconnect",
			"enable reconnect to configure its timing or budget",
		);

	if (handler !== undefined && (typeof handler !== "function" || customTiming))
		throw new InvalidFlumeConfigurationError(
			"nats.reconnectDelayHandler",
			"a synchronous delay callback supplied without reconnectTimeWait, reconnectJitter or reconnectJitterTLS",
		);

	const attempts = options.maxReconnectAttempts ?? -1;
	if (attempts !== -1) validInteger(attempts, "maxReconnectAttempts", 1, 20);
	if (!handler)
		return {
			...options,
			maxReconnectAttempts: attempts,
			reconnectTimeWait: validInteger(
				options.reconnectTimeWait ?? 2000,
				"reconnectTimeWait",
				250,
				30000,
			),
			reconnectJitter: validInteger(
				options.reconnectJitter ?? 1000,
				"reconnectJitter",
				1,
				5000,
			),
			reconnectJitterTLS: validInteger(
				options.reconnectJitterTLS ?? 2000,
				"reconnectJitterTLS",
				1,
				5000,
			),
		};

	return {
		...options,
		maxReconnectAttempts: attempts,
		reconnectDelayHandler: () => {
			// Invalid callback output ends this native episode. A promise returned
			// from JavaScript must also have its rejection observed.
			const delay = handler();
			observeSafely(() => delay);
			const nominal = validInteger(delay, "reconnectDelayHandler", 250, 35000);
			const lower = Math.max(250, Math.floor(nominal * 0.8));
			const upper = Math.min(35000, Math.ceil(nominal * 1.2));
			return lower + Math.floor(Math.random() * (upper - lower + 1));
		},
	};
}
