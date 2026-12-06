import { InvalidDeclarationError } from "./invalid-declaration-error";

const DAY_MS = 24 * 60 * 60 * 1000;
export const MIN_RETENTION_AGE_MS = 60 * 1000;
export const MAX_RETENTION_AGE_MS = 365 * DAY_MS;
export const DEFAULT_RETENTION_AGE_MS = 7 * DAY_MS;

export type RetentionStrategy = "untilAcknowledged" | "window";

export interface RetentionOptions {
	readonly maxAgeMs: number;
	readonly maxEntries?: number;
	readonly maxBytes?: number;
}

export class Retention {
	static readonly DEFAULT = Retention.untilAcknowledged({
		maxAgeMs: DEFAULT_RETENTION_AGE_MS,
	});

	readonly maxAgeMs: number;
	readonly maxEntries?: number;
	readonly maxBytes?: number;

	private constructor(
		readonly strategy: RetentionStrategy,
		options: RetentionOptions,
	) {
		this.maxAgeMs = validAge(options.maxAgeMs);
		if (options.maxEntries !== undefined)
			this.maxEntries = validLimit("maxEntries", options.maxEntries);
		if (options.maxBytes !== undefined)
			this.maxBytes = validLimit("maxBytes", options.maxBytes);
		Object.freeze(this);
	}

	static untilAcknowledged(options: RetentionOptions): Retention {
		return new Retention("untilAcknowledged", options);
	}

	static window(options: RetentionOptions): Retention {
		return new Retention("window", options);
	}
}

function validAge(maxAgeMs: number): number {
	if (!isRetentionAge(maxAgeMs))
		throw new InvalidDeclarationError({
			field: "retention.maxAgeMs",
			requirement: `an integer from ${MIN_RETENTION_AGE_MS} through ${MAX_RETENTION_AGE_MS} ms`,
		});

	return maxAgeMs;
}

export function isRetentionAge(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= MIN_RETENTION_AGE_MS &&
		value <= MAX_RETENTION_AGE_MS
	);
}

function validLimit(limit: "maxEntries" | "maxBytes", value: number): number {
	if (!isRetentionLimit(value))
		throw new InvalidDeclarationError({
			field: `retention.${limit}`,
			requirement: "an integer of at least 1",
		});

	return value;
}

export function isRetentionLimit(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
