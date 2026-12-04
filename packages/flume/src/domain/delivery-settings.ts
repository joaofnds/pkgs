import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export const DEFAULT_RETRY_INITIAL_MS = 1_000;
export const MIN_RETRY_INITIAL_MS = 2;
export const MAX_RETRY_INITIAL_MS = 100_000;
export const DEFAULT_RETRY_MAXIMUM_MS = 100_000;
export const MAX_RETRY_MAXIMUM_MS = 300_000;
export const DEFAULT_RETRY_MULTIPLIER = 2;
export const MIN_RETRY_MULTIPLIER = 1;
export const MAX_RETRY_MULTIPLIER = 4;
export const DEFAULT_JITTER_LOWER_FRACTION = 0.5;
export const MIN_JITTER_LOWER_FRACTION = 0.25;
export const MAX_JITTER_LOWER_FRACTION = 0.75;

export interface RetryDelayOptions {
	readonly initialMs?: number;
	readonly maximumMs?: number;
	readonly multiplier?: number;
	readonly jitterLowerFraction?: number;
}

export interface DeliveryBackoffContext {
	readonly owner: string;
	readonly attempt: number;
	readonly failure?: { readonly name: string; readonly message: string };
}
export type DeliveryBackoff = (
	context: DeliveryBackoffContext,
) => number | undefined;

export class RetryDelaySettings {
	readonly initialMs: number;
	readonly maximumMs: number;
	readonly multiplier: number;
	readonly jitterLowerFraction: number;

	constructor(options: RetryDelayOptions = {}) {
		const {
			initialMs = DEFAULT_RETRY_INITIAL_MS,
			maximumMs = DEFAULT_RETRY_MAXIMUM_MS,
			multiplier = DEFAULT_RETRY_MULTIPLIER,
			jitterLowerFraction = DEFAULT_JITTER_LOWER_FRACTION,
		} = options;

		this.initialMs = milliseconds(
			initialMs,
			"initialMs",
			MIN_RETRY_INITIAL_MS,
			MAX_RETRY_INITIAL_MS,
		);
		this.maximumMs = milliseconds(
			maximumMs,
			"maximumMs",
			initialMs,
			MAX_RETRY_MAXIMUM_MS,
		);
		this.multiplier = ratio(
			multiplier,
			"multiplier",
			MIN_RETRY_MULTIPLIER,
			MAX_RETRY_MULTIPLIER,
		);
		this.jitterLowerFraction = ratio(
			jitterLowerFraction,
			"jitterLowerFraction",
			MIN_JITTER_LOWER_FRACTION,
			MAX_JITTER_LOWER_FRACTION,
		);

		if (!this.canJitter(initialMs))
			throw new InvalidFlumeConfigurationError({
				field: "subscription.retryDelay.initialMs",
				requirement:
					"large enough for at least two distinct jitter samples in milliseconds",
			});
	}

	nominalDelay(attempt: number): number {
		return Math.floor(
			Math.min(
				this.maximumMs,
				this.initialMs * this.multiplier ** (attempt - 1),
			),
		);
	}

	jitterFloor(nominalMs: number): number {
		return Math.ceil(nominalMs * this.jitterLowerFraction);
	}

	canJitter(nominalMs: number): boolean {
		return this.jitterFloor(nominalMs) < nominalMs;
	}
}

function milliseconds(
	value: number,
	option: keyof RetryDelayOptions,
	min: number,
	max: number,
): number {
	if (!Number.isSafeInteger(value) || value < min || value > max)
		throw new InvalidFlumeConfigurationError({
			field: `subscription.retryDelay.${option}`,
			requirement: `an integer from ${min} to ${max} ms`,
		});
	return value;
}

function ratio(
	value: number,
	option: keyof RetryDelayOptions,
	min: number,
	max: number,
): number {
	if (!Number.isFinite(value) || value < min || value > max)
		throw new InvalidFlumeConfigurationError({
			field: `subscription.retryDelay.${option}`,
			requirement: `a number from ${min} to ${max}`,
		});
	return value;
}
