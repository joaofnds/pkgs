import { InvalidDeclarationError } from "./invalid-declaration-error";

export const MIN_MAX_ATTEMPTS = 1;
export const MAX_MAX_ATTEMPTS = 20;
export const DEFAULT_MAX_ATTEMPTS = 5;

export class RetryPolicy {
	readonly maxAttempts: number;

	constructor({ maxAttempts }: { maxAttempts: number }) {
		if (
			!Number.isSafeInteger(maxAttempts) ||
			maxAttempts < MIN_MAX_ATTEMPTS ||
			maxAttempts > MAX_MAX_ATTEMPTS
		)
			throw new InvalidDeclarationError({
				field: "subscription.maxAttempts",
				requirement: `an integer from ${MIN_MAX_ATTEMPTS} through ${MAX_MAX_ATTEMPTS} attempts`,
			});
		this.maxAttempts = maxAttempts;
	}

	exhaustedBy(deliveryCount: number): boolean {
		return deliveryCount > this.maxAttempts;
	}
}
