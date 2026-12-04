import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";
import { boundedSetting, optionBag } from "./option-bag";

export interface RetryDelayOptions {
	readonly initialMs?: number;
	readonly maximumMs?: number;
	readonly multiplier?: number;
	readonly jitterLowerFraction?: number;
}

type Resolved<T> = Readonly<Required<T>> & {
	readonly source: Readonly<Record<keyof T, "default" | "override">>;
};
export type RetryDelaySettings = Resolved<RetryDelayOptions>;

export interface DeliveryBackoffContext {
	readonly owner: string;
	readonly attempt: number;
	readonly failure?: { readonly name: string; readonly message: string };
}
export type DeliveryBackoff = (
	context: DeliveryBackoffContext,
) => number | undefined;

const retrySettings = new WeakSet<object>();

function source(value: unknown) {
	return value === undefined ? "default" : "override";
}

export function resolveRetryDelay(
	input: unknown,
	path = "subscription.retryDelay",
): RetryDelaySettings {
	if (typeof input === "object" && input !== null && retrySettings.has(input))
		return input as RetryDelaySettings;

	const options = optionBag(input, path, [
		"initialMs",
		"maximumMs",
		"multiplier",
		"jitterLowerFraction",
	]);
	const initialMs = boundedSetting(
		options.initialMs,
		`${path}.initialMs`,
		1000,
		2,
		100000,
		"ms",
	);
	const maximumMs = boundedSetting(
		options.maximumMs,
		`${path}.maximumMs`,
		100000,
		initialMs,
		300000,
		"ms",
	);
	const multiplier = boundedSetting(
		options.multiplier,
		`${path}.multiplier`,
		2,
		1,
		4,
		"times the previous interval",
		false,
	);
	const jitterLowerFraction = boundedSetting(
		options.jitterLowerFraction,
		`${path}.jitterLowerFraction`,
		0.5,
		0.25,
		0.75,
		"of the nominal interval",
		false,
	);
	if (Math.ceil(initialMs * jitterLowerFraction) >= initialMs)
		throw new InvalidFlumeConfigurationError(
			`${path}.initialMs`,
			"large enough for at least two distinct jitter samples in milliseconds",
		);

	const settings = Object.freeze({
		initialMs,
		maximumMs,
		multiplier,
		jitterLowerFraction,
		source: Object.freeze({
			initialMs: source(options.initialMs),
			maximumMs: source(options.maximumMs),
			multiplier: source(options.multiplier),
			jitterLowerFraction: source(options.jitterLowerFraction),
		}),
	});
	retrySettings.add(settings);
	return settings;
}
