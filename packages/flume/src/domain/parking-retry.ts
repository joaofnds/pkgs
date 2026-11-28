import { boundedSetting, optionBag } from "./option-bag";

export interface ParkingRetryOptions {
	readonly initialMs?: number;
	readonly maximumMs?: number;
	readonly maxAttempts?: number;
	readonly episodeTimeoutMs?: number;
	readonly attemptTimeoutMs?: number;
	readonly maxPending?: number;
}

export interface ParkingRetrySettings extends Required<ParkingRetryOptions> {
	readonly source: Readonly<
		Record<keyof ParkingRetryOptions, "default" | "override">
	>;
}

export const parkingRetryFields = [
	"initialMs",
	"maximumMs",
	"maxAttempts",
	"episodeTimeoutMs",
	"attemptTimeoutMs",
	"maxPending",
] as const;
const resolved = new WeakSet<ParkingRetrySettings>();

export function resolveParkingRetry(
	input: unknown,
	path: string,
): ParkingRetrySettings {
	if (
		typeof input === "object" &&
		input !== null &&
		resolved.has(input as ParkingRetrySettings)
	)
		return input as ParkingRetrySettings;
	const options = optionBag(input, path, parkingRetryFields);
	const source = (key: keyof ParkingRetryOptions) =>
		options[key] === undefined ? ("default" as const) : ("override" as const);
	const initialMs = boundedSetting(
		options.initialMs,
		`${path}.initialMs`,
		5000,
		2,
		30000,
		"ms",
	);
	const episodeTimeoutMs = boundedSetting(
		options.episodeTimeoutMs,
		`${path}.episodeTimeoutMs`,
		240000,
		1000,
		240000,
		"ms",
	);
	const settings = Object.freeze({
		source: Object.freeze({
			initialMs: source("initialMs"),
			maximumMs: source("maximumMs"),
			maxAttempts: source("maxAttempts"),
			episodeTimeoutMs: source("episodeTimeoutMs"),
			attemptTimeoutMs: source("attemptTimeoutMs"),
			maxPending: source("maxPending"),
		}),
		initialMs,
		maximumMs: boundedSetting(
			options.maximumMs,
			`${path}.maximumMs`,
			30000,
			initialMs,
			30000,
			"ms",
		),
		maxAttempts: boundedSetting(
			options.maxAttempts,
			`${path}.maxAttempts`,
			8,
			1,
			8,
			"attempts",
		),
		episodeTimeoutMs,
		attemptTimeoutMs: boundedSetting(
			options.attemptTimeoutMs,
			`${path}.attemptTimeoutMs`,
			Math.min(5000, episodeTimeoutMs),
			100,
			Math.min(10000, episodeTimeoutMs),
			"ms",
		),
		maxPending: boundedSetting(
			options.maxPending,
			`${path}.maxPending`,
			64,
			1,
			64,
			"pending parking decisions",
		),
	});
	resolved.add(settings);
	return settings;
}
