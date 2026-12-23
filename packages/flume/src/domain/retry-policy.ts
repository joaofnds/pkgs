import { InvalidDeclarationError } from "./invalid-declaration-error";

const MIN_MAX_ATTEMPTS = 1;
const MAX_MAX_ATTEMPTS = 20;
export const DEFAULT_MAX_ATTEMPTS = 5;
const RETRY_INITIAL_MS = 1_000;
const RETRY_MULTIPLIER = 2;
const JITTER_LOWER_FRACTION = 0.5;

export class RetryPolicy {
	readonly maxAttempts: number;

	constructor({ maxAttempts }: { readonly maxAttempts: number }) {
		if (!isMaxAttempts(maxAttempts))
			throw new InvalidDeclarationError({
				field: "subscription.maxAttempts",
				requirement: `an integer from ${MIN_MAX_ATTEMPTS} through ${MAX_MAX_ATTEMPTS} attempts`,
			});

		this.maxAttempts = maxAttempts;
		Object.freeze(this);
	}

	exhaustedBy(deliveryCount: number): boolean {
		return deliveryCount >= this.maxAttempts;
	}

	pastLimit(deliveryCount: number): boolean {
		return deliveryCount > this.maxAttempts;
	}
}

export function isMaxAttempts(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= MIN_MAX_ATTEMPTS &&
		value <= MAX_MAX_ATTEMPTS
	);
}

export function retryDelayMs({
	deliveryCount,
	leaseMs,
	jitter,
}: {
	readonly deliveryCount: number;
	readonly leaseMs: number;
	readonly jitter: number;
}): number {
	const nominal = Math.min(
		leaseMs,
		RETRY_INITIAL_MS * RETRY_MULTIPLIER ** (deliveryCount - 1),
	);
	const lower = Math.ceil(nominal * JITTER_LOWER_FRACTION);

	return lower + Math.floor(jitter * (nominal - lower + 1));
}
