import { InvalidDeclarationError } from "./invalid-declaration-error";
import { isIntegerWithin } from "./is-integer-within";
import { refuseUnsupportedOptions } from "./refuse-unsupported-options";

const DAY_MS = 24 * 60 * 60 * 1000;
export const MIN_RETENTION_AGE_MS = 60 * 1000;
const MAX_RETENTION_AGE_MS = 365 * DAY_MS;
export const DEFAULT_RETENTION_AGE_MS = 7 * DAY_MS;

export type RetentionStrategy = "untilAcknowledged" | "window";

export interface RetentionOptions {
	/** An event leaves at this age, even one that a subscription has not handled. */
	readonly maxAgeMs: number;
	/** A topic that holds this many refuses new events. */
	readonly maxEntries?: number;
	/** A topic that holds this many refuses new events. NATS only. */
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
		{ maxAgeMs, maxEntries, maxBytes, ...unsupported }: RetentionOptions,
	) {
		refuseUnsupportedOptions(unsupported, "retention", InvalidDeclarationError);

		this.maxAgeMs = validAge(maxAgeMs);
		if (maxEntries !== undefined) {
			this.maxEntries = validLimit("maxEntries", maxEntries);
		}
		if (maxBytes !== undefined) {
			this.maxBytes = validLimit("maxBytes", maxBytes);
		}
	}

	/** Removes an event once every subscription has handled it, or at `maxAgeMs`. */
	static untilAcknowledged(options: RetentionOptions): Retention {
		return new Retention("untilAcknowledged", options);
	}

	/**
	 * Keeps every event until `maxAgeMs`, so a subscription added later can begin
	 * with those still there.
	 */
	static window(options: RetentionOptions): Retention {
		return new Retention("window", options);
	}
}

export function isRetentionStrategy(
	value: unknown,
): value is RetentionStrategy {
	return value === "untilAcknowledged" || value === "window";
}

function validAge(maxAgeMs: number): number {
	if (!isRetentionAge(maxAgeMs)) {
		throw new InvalidDeclarationError({
			field: "retention.maxAgeMs",
			requirement: `an integer from ${MIN_RETENTION_AGE_MS} through ${MAX_RETENTION_AGE_MS} ms`,
		});
	}

	return maxAgeMs;
}

export function isRetentionAge(value: unknown): value is number {
	return isIntegerWithin(value, MIN_RETENTION_AGE_MS, MAX_RETENTION_AGE_MS);
}

function validLimit(limit: "maxEntries" | "maxBytes", value: number): number {
	if (!isRetentionLimit(value)) {
		throw new InvalidDeclarationError({
			field: `retention.${limit}`,
			requirement: "an integer of at least 1",
		});
	}

	return value;
}

export function isRetentionLimit(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
