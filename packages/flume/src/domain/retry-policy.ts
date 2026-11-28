import { InvalidRetryPolicyError } from "./invalid-retry-policy-error";

export const DEFAULT_MAX_ATTEMPTS = 5;

export class RetryPolicy {
	readonly maxAttempts: number;

	constructor({ maxAttempts }: { maxAttempts: number }) {
		this.maxAttempts = checkedAttempts(maxAttempts);
	}

	exhaustedBy(deliveryCount: number): boolean {
		return deliveryCount > this.maxAttempts;
	}
}

export function checkedAttempts(
	maxAttempts: unknown,
	field = "subscription.maxAttempts",
): number {
	if (
		typeof maxAttempts !== "number" ||
		!Number.isSafeInteger(maxAttempts) ||
		maxAttempts < 1 ||
		maxAttempts > 20
	) {
		throw new InvalidRetryPolicyError(field);
	}
	return maxAttempts;
}
