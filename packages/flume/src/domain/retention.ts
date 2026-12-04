import { InvalidDeclarationError } from "./invalid-declaration-error";

const DAY_MS = 24 * 60 * 60 * 1000;
export const MIN_RETENTION_AGE_MS = 60 * 1000;
export const MAX_RETENTION_AGE_MS = 365 * DAY_MS;
export const DEFAULT_RETENTION_AGE_MS = 7 * DAY_MS;

export type RetentionStrategy = "untilAcknowledged" | "window";

export class Retention {
	static readonly DEFAULT = Retention.untilAcknowledged({
		maxAgeMs: DEFAULT_RETENTION_AGE_MS,
	});

	private constructor(
		readonly strategy: RetentionStrategy,
		readonly maxAgeMs: number,
	) {
		Object.freeze(this);
	}

	static untilAcknowledged({ maxAgeMs }: { maxAgeMs: number }): Retention {
		return new Retention("untilAcknowledged", validAge(maxAgeMs));
	}

	static window({ maxAgeMs }: { maxAgeMs: number }): Retention {
		return new Retention("window", validAge(maxAgeMs));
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
